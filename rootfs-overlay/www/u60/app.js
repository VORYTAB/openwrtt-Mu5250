(function () {
  'use strict';

  const API = '/cgi-bin/u60-api';
  const NR_BANDS = [1, 3, 5, 8, 20, 28, 38, 40, 41, 77, 78, 79];
  const LTE_BANDS = [1, 3, 5, 7, 8, 20, 28, 34, 38, 39, 40, 41];

  let token = localStorage.getItem('u60_token') || '';
  let curTab = 'home';
  let cellSub = 'nbr';   // nbr | lock | imei
  let hubSub = 'voice';  // voice | sms | oc
  let nbrStreaming = true;
  let nbrFilter = 'all'; // all | inter | intra
  let nbrHoldUntil = 0;
  let nbrSweepOptimisticUntil = 0;
  let state = null;
  let nbrData = null;
  let ocData = null;
  let smsData = null;
  let barkData = null;
  let smsSelKey = null;
  let smsComposeOpen = false;
  let smsPushCfgOpen = false;
  let smsPushTab = '';
  let smsDraftTo = '';
  let smsDraftBody = '';
  let smsReplyDrafts = {};
  let smsListScrollTop = 0;
  let lastPolledSmsUnread = -1;
  let lastPolledSmsCount = -1;
  let lastPolledSmsTime = '';
  let voiceData = null;
  let dialInput = '';
  let showSipPass = false;
  let delays = {};

  // ---------- BROWSER WEBAUDIO <-> WSS 8kHz VOICE ENGINE ----------
  const voiceAudio = {
    ws: null,
    pingTimer: null,
    ctx: null,
    dlMode: '',
    dlDestNode: null,
    dlAudioEl: null,
    dlWriter: null,
    dlGen: null,
    dlPtsUs: 0,
    micStream: null,
    micReady: false,
    spkReady: false,
    trackReader: null,
    ulCtx: null,
    procNode: null,
    srcNode: null,
    sinkNode: null,
    workletUrl: null,
    realmIframe: null,
    active: false,
    sawInCall: false,
    nextPlayTime: 0,
    ulBuf: new Int16Array(160),
    ulPos: 0,
    posFrac: 0
  };

  const VOICE_WORKLET_CODE = [
    'class U60VoiceCapture extends AudioWorkletProcessor {',
    '  constructor() {',
    '    super();',
    '    this.buf = new Int16Array(160);',
    '    this.pos = 0;',
    '    this.frac = 0;',
    '  }',
    '  process(inputs) {',
    '    const ch = inputs && inputs[0] && inputs[0][0];',
    '    if (!ch || !ch.length) return true;',
    '    const ratio = (sampleRate || 48000) / 8000.0;',
    '    let p = this.frac;',
    '    while (p < ch.length) {',
    '      const i0 = p | 0;',
    '      let i1 = Math.floor(p + ratio);',
    '      if (i1 <= i0) i1 = i0 + 1;',
    '      if (i1 > ch.length) i1 = ch.length;',
    '      let sum = 0;',
    '      for (let k = i0; k < i1; k++) sum += ch[k];',
    '      let s = sum / (i1 - i0);',
    '      if (s > 1) s = 1; else if (s < -1) s = -1;',
    '      this.buf[this.pos++] = s < 0 ? (s * 32768) : (s * 32767);',
    '      if (this.pos >= 160) {',
    '        const out = new Int16Array(this.buf);',
    '        this.port.postMessage(out.buffer, [out.buffer]);',
    '        this.pos = 0;',
    '      }',
    '      p += ratio;',
    '    }',
    '    this.frac = p - ch.length;',
    '    return true;',
    '  }',
    '}',
    'registerProcessor("u60-voice-capture", U60VoiceCapture);'
  ].join('\n');

  function getCleanMediaRealm() {
    if (voiceAudio.realmIframe && voiceAudio.realmIframe.contentWindow) {
      return voiceAudio.realmIframe.contentWindow;
    }
    try {
      const ifr = document.createElement('iframe');
      ifr.style.display = 'none';
      ifr.setAttribute('aria-hidden', 'true');
      ifr.setAttribute('allow', 'microphone; autoplay');
      (document.body || document.documentElement).appendChild(ifr);
      voiceAudio.realmIframe = ifr;
      return ifr.contentWindow || window;
    } catch (e) {
      return window;
    }
  }

  function fmtCallDur(sec) {
    sec = Math.max(0, Math.floor(Number(sec || 0)));
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return (m < 10 ? '0' + m : '' + m) + ':' + (s < 10 ? '0' + s : '' + s);
  }

  function callStateLabel(st, vmActive) {
    if (vmActive) return '语音信箱自动答录留言中...';
    if (st === 'incoming') return '来电振铃中';
    if (st === 'dialing') return '正在呼叫...';
    if (st === 'alerting') return '对方振铃中...';
    if (st === 'active') return '通话中';
    if (st === 'holding') return '通话保持';
    if (st === 'ending') return '正在挂断...';
    if (st === 'disabled') return '语音总开关已关闭';
    return '待机就绪';
  }

  function stopWebVoiceAudio(silent) {
    voiceAudio.active = false;
    voiceAudio.sawInCall = false;
    voiceAudio.micReady = false;
    voiceAudio.spkReady = false;
    if (voiceAudio.pingTimer) {
      clearInterval(voiceAudio.pingTimer);
      voiceAudio.pingTimer = null;
    }
    if (voiceAudio.trackReader) {
      const tr = voiceAudio.trackReader;
      voiceAudio.trackReader = null;
      try { tr.cancel(); } catch (e) {}
    }
    if (voiceAudio.procNode) {
      try {
        if (voiceAudio.procNode.port) voiceAudio.procNode.port.onmessage = null;
        voiceAudio.procNode.onaudioprocess = null;
        voiceAudio.procNode.disconnect();
      } catch (e) {}
      voiceAudio.procNode = null;
    }
    if (voiceAudio.sinkNode) {
      try { voiceAudio.sinkNode.disconnect(); } catch (e) {}
      voiceAudio.sinkNode = null;
    }
    if (voiceAudio.srcNode) {
      try { voiceAudio.srcNode.disconnect(); } catch (e) {}
      voiceAudio.srcNode = null;
    }
    if (voiceAudio.micStream) {
      try { voiceAudio.micStream.getTracks().forEach(t => t.stop()); } catch (e) {}
      voiceAudio.micStream = null;
    }
    if (voiceAudio.dlWriter) {
      const dw = voiceAudio.dlWriter;
      voiceAudio.dlWriter = null;
      try { dw.close(); } catch (e) {}
    }
    if (voiceAudio.dlGen) {
      const dg = voiceAudio.dlGen;
      voiceAudio.dlGen = null;
      try { dg.stop(); } catch (e) {}
    }
    if (voiceAudio.mediaRecorder) {
      const mr = voiceAudio.mediaRecorder;
      voiceAudio.mediaRecorder = null;
      mr.ondataavailable = null;
      try { if (mr.state !== 'inactive') mr.stop(); } catch (e) {}
    }
    if (voiceAudio.dlAudioEl) {
      const da = voiceAudio.dlAudioEl;
      voiceAudio.dlAudioEl = null;
      try { da.pause(); da.srcObject = null; if (da.parentNode) da.parentNode.removeChild(da); } catch (e) {}
    }
    voiceAudio.dlDestNode = null;
    voiceAudio.dlMode = '';
    if (voiceAudio.ws) {
      const ws = voiceAudio.ws;
      voiceAudio.ws = null;
      try {
        ws.onclose = null;
        ws.onerror = null;
        ws.onmessage = null;
        ws.close();
      } catch (e) {}
    }
    if (voiceAudio.ulCtx) {
      const uctx = voiceAudio.ulCtx;
      voiceAudio.ulCtx = null;
      try { uctx.close(); } catch (e) {}
    }
    if (voiceAudio.ctx) {
      const ctx = voiceAudio.ctx;
      voiceAudio.ctx = null;
      try { ctx.close(); } catch (e) {}
    }
    if (voiceAudio.workletUrl) {
      try { URL.revokeObjectURL(voiceAudio.workletUrl); } catch (e) {}
      voiceAudio.workletUrl = null;
    }
    voiceAudio.ulPos = 0;
    voiceAudio.posFrac = 0;
    if (!silent && curTab === 'hub' && hubSub === 'voice') renderHub();
    updateCallFloat();
  }

  function pushFloatTo8k(input, inRate) {
    if (!voiceAudio.ws || voiceAudio.ws.readyState !== 1) return;
    const ratio = (inRate || 48000) / 8000.0;
    let pos = voiceAudio.posFrac;
    while (pos < input.length) {
      const i0 = Math.floor(pos);
      const i1 = Math.min(input.length, Math.max(i0 + 1, Math.floor(pos + ratio)));
      let sum = 0;
      for (let k = i0; k < i1; k++) sum += input[k];
      const s = Math.max(-1, Math.min(1, sum / (i1 - i0)));
      voiceAudio.ulBuf[voiceAudio.ulPos++] = s < 0 ? (s * 32768) : (s * 32767);
      if (voiceAudio.ulPos >= 160) {
        voiceAudio.ulFrames = (voiceAudio.ulFrames || 0) + 1;
        if (!voiceAudio.micReady && voiceAudio.active) voiceAudio.micReady = true;
        const pkt = new Int16Array(voiceAudio.ulBuf);
        try { voiceAudio.ws.send(pkt.buffer); } catch (we) {}
        voiceAudio.ulPos = 0;
      }
      pos += ratio;
    }
    voiceAudio.posFrac = pos - input.length;
  }

  function activateAppMstgDownlink() {
    const cleanWin = getCleanMediaRealm();
    const MSTG = (cleanWin && cleanWin.MediaStreamTrackGenerator) || window.MediaStreamTrackGenerator;
    const AD = (cleanWin && cleanWin.AudioData) || window.AudioData;
    if (typeof MSTG !== 'function' || typeof AD !== 'function') return false;
    try {
      const gen = new MSTG({ kind: 'audio' });
      const writer = gen.writable.getWriter();
      const MS = window.MediaStream || (cleanWin && cleanWin.MediaStream);
      const ael = document.createElement('audio');
      ael.autoplay = true;
      ael.playsInline = true;
      ael.muted = false;
      ael.volume = 1.0;
      ael.style.cssText = 'position:fixed;left:-9999px;top:-9999px;width:1px;height:1px;opacity:0;pointer-events:none;';
      (document.body || document.documentElement).appendChild(ael);
      ael.srcObject = new MS([gen]);
      ael.play().catch(() => {});
      voiceAudio.dlMode = 'mstg';
      voiceAudio.dlGen = gen;
      voiceAudio.dlWriter = writer;
      voiceAudio.dlAudioEl = ael;
      voiceAudio.dlPtsUs = 0;
      voiceAudio.spkReady = true;
      return true;
    } catch (e) {
      return false;
    }
  }

  async function tryAppRealmDownlinkCtx(win) {
    const AC = win && (win.AudioContext || win.webkitAudioContext);
    if (typeof AC !== 'function') return false;
    let ctx = null;
    try {
      ctx = new AC();
      const tb = ctx.createBuffer(1, 1, 8000);
      const ts = ctx.createBufferSource();
      ts.buffer = tb;
      ts.connect(ctx.destination);
      ts.disconnect();
      if (ctx.state === 'suspended') await ctx.resume().catch(() => {});
      if (ctx.state === 'running') {
        voiceAudio.ctx = ctx;
        voiceAudio.dlMode = 'webaudio';
        voiceAudio.spkReady = true;
        return true;
      }
      try { ctx.close(); } catch (ce) {}
      return false;
    } catch (e) {
      if (ctx) { try { ctx.close(); } catch (ce2) {} }
      return false;
    }
  }

  async function initAppDownlink() {
    const cleanWin = getCleanMediaRealm();
    if (await tryAppRealmDownlinkCtx(cleanWin)) return true;
    if (await tryAppRealmDownlinkCtx(window)) return true;
    if (activateAppMstgDownlink()) return true;
    return false;
  }

  function playAppDownlinkPcm16(pcm16) {
    if (!pcm16 || !pcm16.length) return;
    if (voiceAudio.dlMode === 'mstg' && voiceAudio.dlWriter) {
      try {
        const cleanWin = getCleanMediaRealm();
        const AD = (cleanWin && cleanWin.AudioData) || window.AudioData;
        if (voiceAudio.dlAudioEl && voiceAudio.dlAudioEl.paused) {
          voiceAudio.dlAudioEl.play().catch(() => {});
        }
        let baseUs = Math.round(((window.performance && performance.now) ? performance.now() : Date.now()) * 1000);
        if (baseUs <= voiceAudio.dlPtsUs) baseUs = voiceAudio.dlPtsUs + 10000;
        const step = 80;
        for (let off = 0; off < pcm16.length; off += step) {
          const len = Math.min(step, pcm16.length - off);
          const f32 = new Float32Array(len);
          for (let i = 0; i < len; i++) f32[i] = pcm16[off + i] / 32768.0;
          const tsUs = baseUs + Math.round((off * 1000000) / 8000);
          voiceAudio.dlPtsUs = tsUs;
          const ad = new AD({
            format: 'f32-planar',
            sampleRate: 8000,
            numberOfFrames: len,
            numberOfChannels: 1,
            timestamp: tsUs,
            data: f32
          });
          voiceAudio.dlWriter.write(ad).then(
            () => { try { ad.close(); } catch (e) {} },
            () => { try { ad.close(); } catch (e) {} }
          );
        }
        return;
      } catch (e) {}
    }

    if (!voiceAudio.ctx) {
      if (activateAppMstgDownlink()) playAppDownlinkPcm16(pcm16);
      return;
    }
    try {
      if (voiceAudio.ctx.state === 'suspended') voiceAudio.ctx.resume().catch(() => {});
      const abuf = voiceAudio.ctx.createBuffer(1, pcm16.length, 8000);
      const ch = abuf.getChannelData(0);
      for (let i = 0; i < pcm16.length; i++) ch[i] = pcm16[i] / 32768.0;
      const now = voiceAudio.ctx.currentTime;
      if (voiceAudio.nextPlayTime < now || voiceAudio.nextPlayTime > now + 0.18) {
        voiceAudio.nextPlayTime = now + 0.035;
      }
      const bsrc = voiceAudio.ctx.createBufferSource();
      bsrc.buffer = abuf;
      try {
        bsrc.connect(voiceAudio.dlMode === 'webaudio-msd' && voiceAudio.dlDestNode ? voiceAudio.dlDestNode : voiceAudio.ctx.destination);
      } catch (connErr) {
        if (String(connErr && connErr.message || '').includes('call stack') && activateAppMstgDownlink()) {
          try { voiceAudio.ctx.close(); } catch (ce) {}
          voiceAudio.ctx = null;
          playAppDownlinkPcm16(pcm16);
          return;
        }
      }
      bsrc.start(voiceAudio.nextPlayTime);
      voiceAudio.nextPlayTime += abuf.duration;
    } catch (e2) {}
  }

  async function acquireAppMicStream() {
    const constraints = {
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 }
    };
    const cleanWin = getCleanMediaRealm();
    const isStack = (err) => err && (err.name === 'RangeError' || (err instanceof RangeError) || String(err.message || err || '').includes('call stack'));

    const tryModern = (w) => new Promise((resolve, reject) => {
      try {
        const md = w && w.navigator && w.navigator.mediaDevices;
        if (!md || typeof md.getUserMedia !== 'function') return reject(new Error('NO_API'));
        md.getUserMedia(constraints).then(resolve, reject);
      } catch (e) { reject(e); }
    });

    const tryLegacy = (w) => new Promise((resolve, reject) => {
      try {
        const nav = w && w.navigator;
        const fn = nav && (nav.webkitGetUserMedia || nav.mozGetUserMedia || nav.getUserMedia);
        if (typeof fn !== 'function') return reject(new Error('NO_API'));
        fn.call(nav, constraints, resolve, reject);
      } catch (e) { reject(e); }
    });

    let lastErr = null;
    const attempts = [
      { iframe: true, fn: () => tryModern(cleanWin) },
      { iframe: true, fn: () => tryLegacy(cleanWin) },
      { iframe: false, fn: () => tryLegacy(window) },
      { iframe: false, fn: () => tryModern(window) }
    ];
    for (const item of attempts) {
      try {
        return await item.fn();
      } catch (err) {
        lastErr = err;
        if (item.iframe || isStack(err) || (err && err.message === 'NO_API')) continue;
        throw err;
      }
    }
    throw (lastErr || new Error('无法获取麦克风音轨'));
  }

  function tryAppRealmWebAudioCapture(win, stream) {
    return new Promise((resolve, reject) => {
      const AC = win && (win.AudioContext || win.webkitAudioContext);
      if (typeof AC !== 'function') return reject(new Error('NO_AC'));
      let uctx = null;
      try { uctx = new AC(); } catch (e) { return reject(e); }
      const cleanup = () => { if (uctx) { try { uctx.close(); } catch (ce) {} uctx = null; } };

      const rp = (uctx.state === 'suspended' && uctx.resume) ? uctx.resume() : Promise.resolve();
      rp.then(() => {
        if (!uctx || uctx.state !== 'running') { cleanup(); return reject(new Error('SUSPENDED')); }
        let src = null;
        try { src = uctx.createMediaStreamSource(stream); } catch (se) { cleanup(); return reject(se); }

        const tryScript = () => {
          let settled = false;
          let proc = null;
          let sink = null;
          try {
            proc = uctx.createScriptProcessor(1024, 1, 1);
            const inRate = uctx.sampleRate || 48000;
            proc.onaudioprocess = (e) => {
              if (!settled) {
                settled = true;
                voiceAudio.ulCtx = uctx;
                voiceAudio.srcNode = src;
                voiceAudio.procNode = proc;
                voiceAudio.sinkNode = (sink && sink !== uctx.destination) ? sink : null;
                voiceAudio.micReady = true;
                resolve(true);
              }
              pushFloatTo8k(e.inputBuffer.getChannelData(0), inRate);
            };
            try { src.connect(proc); } catch (ce1) {}
            try {
              sink = uctx.createMediaStreamDestination ? uctx.createMediaStreamDestination() : uctx.destination;
            } catch (msdErr) {
              sink = uctx.destination;
            }
            try { proc.connect(sink); } catch (ce2) {}
          } catch (pe) { cleanup(); return reject(pe); }
          setTimeout(() => {
            if (!settled) {
              settled = true;
              if (proc) { proc.onaudioprocess = null; try { proc.disconnect(); } catch (e) {} }
              try { src.disconnect(); } catch (e2) {}
              cleanup();
              reject(new Error('NO_SCRIPT_FRAMES'));
            }
          }, 550);
        };

        const AWNode = win.AudioWorkletNode;
        const BlobCtor = win.Blob || window.Blob;
        const URLObj = win.URL || window.URL;
        if (uctx.audioWorklet && typeof AWNode === 'function' && BlobCtor && URLObj && URLObj.createObjectURL) {
          const blob = new BlobCtor([VOICE_WORKLET_CODE], { type: 'application/javascript' });
          const url = URLObj.createObjectURL(blob);
          uctx.audioWorklet.addModule(url).then(() => {
            let settledWk = false;
            const wn = new AWNode(uctx, 'u60-voice-capture', { numberOfInputs: 1, numberOfOutputs: 0 });
            wn.port.onmessage = (mev) => {
              voiceAudio.ulFrames = (voiceAudio.ulFrames || 0) + 1;
              if (!settledWk) {
                settledWk = true;
                voiceAudio.ulCtx = uctx;
                voiceAudio.srcNode = src;
                voiceAudio.procNode = wn;
                voiceAudio.workletUrl = url;
                voiceAudio.micReady = true;
                resolve(true);
              }
              if (voiceAudio.ws && voiceAudio.ws.readyState === 1 && mev.data) {
                try { voiceAudio.ws.send(mev.data); } catch (we) {}
              }
            };
            try { src.connect(wn); } catch (ceWk) {}
            setTimeout(() => {
              if (!settledWk) {
                settledWk = true;
                wn.port.onmessage = null;
                try { wn.disconnect(); } catch (e) {}
                try { URLObj.revokeObjectURL(url); } catch (e2) {}
                tryScript();
              }
            }, 500);
          }).catch(() => {
            try { URLObj.revokeObjectURL(url); } catch (e) {}
            tryScript();
          });
        } else {
          tryScript();
        }
      }, (re) => { cleanup(); reject(re); });
    });
  }

  function tryAppWebmRecorderCapture(stream) {
    return new Promise((resolve, reject) => {
      const cleanWin = getCleanMediaRealm();
      const MRCtor = (cleanWin && cleanWin.MediaRecorder) || window.MediaRecorder;
      if (typeof MRCtor !== 'function' || !MRCtor.isTypeSupported || !MRCtor.isTypeSupported('audio/webm;codecs=pcm')) {
        return reject(new Error('NO_WEBM_PCM'));
      }
      let rec = null;
      try { rec = new MRCtor(stream, { mimeType: 'audio/webm;codecs=pcm' }); } catch (e) { return reject(e); }
      const tracks = stream.getAudioTracks ? stream.getAudioTracks() : [];
      const settings = (tracks[0] && tracks[0].getSettings) ? tracks[0].getSettings() : {};
      let inRate = settings.sampleRate || 48000;
      let channels = settings.channelCount || 1;
      let bitDepth = 32;
      let buf = new Uint8Array(0);
      let settled = false;

      const readVint = (b, pos, strip) => {
        if (pos >= b.length || b[pos] === 0) return null;
        let len = 1, mask = 0x80;
        while (len <= 8 && (b[pos] & mask) === 0) { len++; mask >>= 1; }
        if (len > 8 || pos + len > b.length) return null;
        let val = strip ? (b[pos] & (mask - 1)) : b[pos];
        let allOnes = strip && (val === (mask - 1));
        for (let i = 1; i < len; i++) {
          val = val * 256 + b[pos + i];
          if (b[pos + i] !== 0xFF) allOnes = false;
        }
        return { val, len, unknown: allOnes };
      };
      const isMaster = (id) => id === 0x1A45DFA3 || id === 0x18538067 || id === 0x1654AE6B || id === 0xAE || id === 0xE1 || id === 0x1F43B675;

      rec.ondataavailable = (ev) => {
        if (!ev || !ev.data || !ev.data.size || !voiceAudio.active) return;
        ev.data.arrayBuffer().then((ab) => {
          const chunk = new Uint8Array(ab);
          const merged = new Uint8Array(buf.length + chunk.length);
          merged.set(buf, 0);
          merged.set(chunk, buf.length);
          buf = merged;
          let off = 0;
          while (off < buf.length) {
            const idV = readVint(buf, off, false);
            if (!idV) break;
            const szV = readVint(buf, off + idV.len, true);
            if (!szV) break;
            const hdrEnd = off + idV.len + szV.len;
            if (isMaster(idV.val) || szV.unknown) { off = hdrEnd; continue; }
            if (hdrEnd + szV.val > buf.length) break;
            const pStart = hdrEnd, pLen = szV.val;
            if (idV.val === 0x9F && pLen >= 1) channels = Math.max(1, buf[pStart]);
            else if (idV.val === 0x6264 && pLen >= 1) bitDepth = buf[pStart];
            else if (idV.val === 0xB5 && (pLen === 4 || pLen === 8)) {
              const dvR = new DataView(buf.buffer, buf.byteOffset + pStart, pLen);
              const sr = pLen === 8 ? dvR.getFloat64(0, false) : dvR.getFloat32(0, false);
              if (sr >= 8000 && sr <= 192000) inRate = Math.round(sr);
            } else if (idV.val === 0xA3 && pLen > 4) {
              const aBytes = pLen - 4;
              const dv = new DataView(buf.buffer, buf.byteOffset + pStart + 4, aBytes);
              if (bitDepth === 16) {
                const n = Math.floor(aBytes / (2 * channels));
                if (n > 0) {
                  const f = new Float32Array(n);
                  for (let k = 0; k < n; k++) f[k] = dv.getInt16(k * channels * 2, true) / 32768.0;
                  pushFloatTo8k(f, inRate);
                }
              } else {
                const n = Math.floor(aBytes / (4 * channels));
                if (n > 0) {
                  const f = new Float32Array(n);
                  for (let k = 0; k < n; k++) f[k] = dv.getFloat32(k * channels * 4, true);
                  pushFloatTo8k(f, inRate);
                }
              }
              if (!settled) {
                settled = true;
                voiceAudio.mediaRecorder = rec;
                voiceAudio.micReady = true;
                resolve(true);
              }
            }
            off = hdrEnd + pLen;
          }
          if (off > 0) buf = buf.slice(off);
        }).catch(() => {});
      };
      rec.onerror = (ev) => {
        if (!settled) { settled = true; try { rec.stop(); } catch (e) {} reject((ev && ev.error) || new Error('REC_ERR')); }
      };
      try { rec.start(20); } catch (se) { return reject(se); }
      setTimeout(() => {
        if (!settled) { settled = true; try { rec.stop(); } catch (e) {} reject(new Error('REC_TIMEOUT')); }
      }, 450);
    });
  }

  async function startWebVoiceAudio() {
    if (voiceAudio.active && voiceAudio.ws && voiceAudio.ws.readyState <= 1 && voiceAudio.micReady) return true;
    if (!window.isSecureContext) {
      toast('浏览器音频需要 HTTPS 安全上下文，请点上方「切换至 HTTPS」按钮', true);
      return false;
    }
    try {
      if (!voiceData || !voiceData.ws_token) {
        voiceData = await api('voice_status').catch(() => voiceData || {});
      }
      const wsTok = (voiceData && voiceData.ws_token) || token || '';
      const cleanWin = getCleanMediaRealm();

      // 1. Connect WebSocket + Speaker Downlink immediately
      if (!voiceAudio.ws || voiceAudio.ws.readyState > 1) {
        const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
        const wsHost = (location.hostname === 'localhost' || location.hostname === '[::1]') ? '127.0.0.1' : location.hostname;
        const hostPort = location.protocol === 'https:' ? location.host : (wsHost + ':8443');
        const wsUrl = `${proto}//${hostPort}/ws-voice?token=${encodeURIComponent(wsTok)}`;
        const ws = new window.WebSocket(wsUrl);
        ws.binaryType = 'arraybuffer';

        const curSt = (voiceData && voiceData.call_state) || (state && state.voice && state.voice.call_state) || 'idle';
        voiceAudio.ws = ws;
        voiceAudio.active = true;
        voiceAudio.sawInCall = ['incoming', 'dialing', 'alerting', 'active', 'holding'].includes(curSt);
        voiceAudio.nextPlayTime = 0;
        voiceAudio.ulPos = 0;
        voiceAudio.posFrac = 0;

        if (voiceAudio.pingTimer) clearInterval(voiceAudio.pingTimer);
        voiceAudio.pingTimer = setInterval(() => {
          if (voiceAudio.ws && voiceAudio.ws.readyState === 1) {
            try { voiceAudio.ws.send('{"ping":1}'); } catch (e) {}
          }
        }, 25000);

        const onAppBinaryPcm = (ab) => {
          if (!ab || typeof ab.byteLength !== 'number' || ab.byteLength < 2) return;
          playAppDownlinkPcm16(new Int16Array(ab));
        };

        ws.onmessage = (ev) => {
          if (typeof ev.data === 'string') {
            try {
              const j = JSON.parse(ev.data);
              if (j && j.ok && j.call_state) {
                if (['incoming', 'dialing', 'alerting', 'active', 'holding', 'ending'].includes(j.call_state)) {
                  voiceAudio.sawInCall = true;
                }
                voiceData = Object.assign({}, voiceData || {}, j);
                if (state) state.voice = Object.assign({}, state.voice || {}, j);
                patchVoiceLive(getMergedVoice());
                updateCallFloat();
              }
            } catch (e) {}
            return;
          }
          if (ev.data && typeof ev.data.arrayBuffer === 'function') {
            ev.data.arrayBuffer().then(onAppBinaryPcm).catch(() => {});
            return;
          }
          onAppBinaryPcm(ev.data);
        };

        ws.onclose = () => {
          if (voiceAudio.active) stopWebVoiceAudio(false);
        };
        ws.onerror = () => {
          toast('网页语音通道连接异常', true);
        };

        await initAppDownlink();
      }

      // 2. Acquire Microphone + 8 kHz Uplink independently
      voiceAudio.ulFrames = 0;
      const stream = await acquireAppMicStream();
      voiceAudio.micStream = stream;

      try {
        await tryAppRealmWebAudioCapture(cleanWin, stream);
      } catch (e1) {
        try {
          await tryAppRealmWebAudioCapture(window, stream);
        } catch (e2) {
          await tryAppWebmRecorderCapture(stream);
        }
      }

      try { if (curTab === 'hub' && hubSub === 'voice' && !isVmAudioPlaying()) renderHub(); } catch (re) {}
      try { updateCallFloat(); } catch (ue) {}
      return true;
    } catch (err) {
      console.error('[u60-voice-app] mic error:', err);
      if (voiceAudio.ulFrames > 0 || voiceAudio.micReady) {
        voiceAudio.micReady = true;
        try { if (curTab === 'hub' && hubSub === 'voice' && !isVmAudioPlaying()) renderHub(); } catch (re2) {}
        try { updateCallFloat(); } catch (ue2) {}
        return true;
      }
      await new Promise((r) => setTimeout(r, 380));
      if (voiceAudio.ulFrames > 0 || voiceAudio.micReady) {
        voiceAudio.micReady = true;
        try { if (curTab === 'hub' && hubSub === 'voice' && !isVmAudioPlaying()) renderHub(); } catch (re3) {}
        try { updateCallFloat(); } catch (ue3) {}
        return true;
      }
      voiceAudio.micReady = false;
      if (voiceAudio.spkReady) {
        try { if (curTab === 'hub' && hubSub === 'voice' && !isVmAudioPlaying()) renderHub(); } catch (re4) {}
        try { updateCallFloat(); } catch (ue4) {}
        toast('麦克风未就绪，已保持扬声器收听连接', true);
        return true;
      }
      stopWebVoiceAudio(true);
      toast('无法启用麦克风：' + ((err && err.message) || '权限被拒绝'), true);
      return false;
    }
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function fmtBps(bps) {
    bps = Number(bps || 0);
    if (bps >= 1e9) return (bps / 1e9).toFixed(2) + ' Gbps';
    if (bps >= 1e6) return (bps / 1e6).toFixed(2) + ' Mbps';
    if (bps >= 1e3) return (bps / 1e3).toFixed(1) + ' Kbps';
    return bps + ' bps';
  }

  function fmtBytes(b) {
    b = Number(b || 0);
    if (b >= 1073741824) return (b / 1073741824).toFixed(2) + ' GB';
    if (b >= 1048576) return (b / 1048576).toFixed(1) + ' MB';
    if (b >= 1024) return (b / 1024).toFixed(1) + ' KB';
    return b + ' B';
  }

  function fmtUptime(s) {
    s = Number(s || 0);
    const d = Math.floor(s / 86400);
    const h = Math.floor((s % 86400) / 3600);
    const m = Math.floor((s % 3600) / 60);
    return (d ? d + '天 ' : '') + h + '小时 ' + m + '分';
  }

  function pct(v, lo, hi) {
    if (v == null || isNaN(v)) return 0;
    return Math.max(4, Math.min(100, Math.round(((v - lo) / (hi - lo)) * 100)));
  }

  let toastTimer = null;
  function toast(msg, isWarn) {
    const el = document.getElementById('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    const keep = isWarn || /失败|错误|回滚|异常|不能为空|不合法|请先/.test(String(msg || ''));
    el.onclick = () => el.classList.add('hidden');
    if (!keep) {
      toastTimer = setTimeout(() => el.classList.add('hidden'), 2000);
    }
  }

  const READ_ONLY_ACTIONS = new Set([
    'status', 'neighbors', 'sms_list', 'bark_status', 'wifi_status',
    'wifi_qr', 'wifi_scan', 'oc_proxies', 'theme_list', 'traffic_get',
    'speedtest_get', 'ip_check', 'voice_status'
  ]);

  async function api(action, body) {
    const headers = { 'Accept': 'application/json', 'X-U60-API': '1' };
    if (token) headers['Authorization'] = 'Bearer ' + token;
    let opts;
    if (body || !READ_ONLY_ACTIONS.has(action)) {
      headers['Content-Type'] = 'application/json';
      opts = { method: 'POST', headers, credentials: 'same-origin', body: JSON.stringify({ action, ...(body || {}) }) };
    } else {
      opts = { method: 'GET', headers, credentials: 'same-origin' };
    }
    const r = await fetch(API + '?action=' + encodeURIComponent(action), opts);
    const j = await r.json().catch(() => ({}));
    if (r.status === 401 || j.auth_required) {
      document.getElementById('login-modal').classList.remove('hidden');
      throw new Error('AUTH');
    }
    return j;
  }

  function qciText(qci) {
    qci = Number(qci || 0);
    if (qci === 1 || qci === 2) return '会话语音 / 视频承载 (GBR)';
    if (qci === 5) return 'IMS 信令承载';
    if (qci === 6) return '高优先级数据承载 (QCI 6)';
    if (qci === 7) return '实时媒体数据承载 (QCI 7)';
    if (qci === 8) return '优选商业数据承载 (QCI 8)';
    if (qci === 9) return '标准默认数据承载 (QCI 9)';
    return qci ? '标准数据承载' : '等待会话协商';
  }

  function updateHeader(st) {
    if (!st) return;
    const m = st.modem || {};
    const p = st.power || {};
    const air = !!st.airplane_mode;
    document.getElementById('hdr-title').textContent = air ? 'U60 Pro · 飞行模式' : ((m.operator_zh || 'U60 Pro') + ' · ' + (m.rat || '5G'));
    document.getElementById('hdr-sub').textContent = air
      ? '蜂窝射频已关闭 · Wi-Fi 保持可用'
      : ('频段 ' + (m.band || '--') + ' · ↓ ' + fmtBps((st.wan || {}).rx_bps));
    const batEl = document.getElementById('hdr-bat');
    const pTag = p.mode === 'otg' ? 'OTG ' : (p.mode === 'direct' ? '直供 ' : (p.charging ? '充电 ' : ''));
    batEl.textContent = pTag + (p.battery_pct != null ? p.battery_pct + '%' : '--%');
    const dot = document.getElementById('hdr-dot');
    dot.style.background = air ? '#f59e0b' : (m.registered ? '#10b981' : '#f59e0b');
  }

  // ---------- TAB 1: HOME ----------
  function renderHome() {
    const st = state || {};
    const m = st.modem || {};
    const w = st.wan || {};
    const p = st.power || {};
    const wf = st.wifi || {};
    const prx = st.proxy || {};
    const cl = m.cell_lock || {};
    const r2 = (wf.radios && wf.radios['2g']) || {};
    const r5 = (wf.radios && wf.radios['5g']) || {};
    const r6 = (wf.radios && wf.radios['6g']) || {};
    const rsrp = Number(m.rsrp != null ? m.rsrp : -110);
    const sinr = Number(m.sinr != null ? m.sinr : 0);
    const rsrq = Number(m.rsrq != null ? m.rsrq : -14);
    const rssi = Number(m.rssi != null ? m.rssi : -80);

    const wfTags = [];
    if (r2.active) wfTags.push('2.4G');
    if (r5.active) wfTags.push('5G');
    if (r6.active) wfTags.push('6G·320MHz');
    const wiredCli = (wf.clients || []).find(c => c && c.wired);

    const caChips = (m.carriers || []).map((c, idx) =>
      `<span class="badge ${idx === 0 ? 'b-purp' : 'b-blue'}">${idx === 0 ? 'PCC' : 'SCC' + idx} ${esc(c.band)} (${c.bandwidth_mhz || '--'} MHz · ${c.arfcn})</span>`
    ).join(' ');

    const air = !!st.airplane_mode;

    document.getElementById('main-view').innerHTML = `
      <section class="card hero-card">
        <div class="row-between">
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            <span class="badge ${air ? 'b-amber' : 'b-green'}" id="hm-rat">${air ? '飞行模式' : esc(m.rat || '5G')}</span>
            ${(!air && m.roaming) ? '<span class="badge b-amber">R</span>' : ''}
            <span class="badge b-blue" id="hm-band">${air ? '射频已关' : (esc(m.band || '--') + ' · ' + (m.bandwidth_mhz || 0) + ' MHz')}</span>
            ${(cl.nr_locked || cl.lte_locked) ? '<span class="badge b-amber">小区锁定</span>' : ''}
          </div>
          <span class="muted" id="hm-pci">${air ? 'PCI -- · ARFCN --' : `PCI ${m.pci ?? '--'} · ARFCN ${m.arfcn ?? '--'}`}</span>
        </div>
        <div class="hero-op" id="hm-op">${air ? '蜂窝射频已关闭' : esc(m.operator_zh || '搜索网络中')}</div>
        <div class="muted" id="hm-ip">WAN: ${esc(w.ipv4 || '--')}${w.ipv6 ? ' · IPv6 已连接' : ''}</div>
        <div class="speed-grid">
          <div>
            <div class="mini-lbl">实时下行速率</div>
            <div class="speed-val" style="color:#34d399;" id="hm-rx">↓ ${fmtBps(w.rx_bps)}</div>
            <div class="muted" id="hm-rxb">累计 ${fmtBytes(w.rx_bytes)}</div>
          </div>
          <div>
            <div class="mini-lbl">实时上行速率</div>
            <div class="speed-val" style="color:#38bdf8;" id="hm-tx">↑ ${fmtBps(w.tx_bps)}</div>
            <div class="muted" id="hm-txb">累计 ${fmtBytes(w.tx_bytes)}</div>
          </div>
        </div>
      </section>

      <section class="grid-2">
        <div class="card">
          <div class="mini-lbl">承载优先级 (QCI / 5QI)</div>
          <div style="font-size:22px;font-weight:800;color:#34d399;margin:4px 0;" id="hm-qci">${m.qci ? ('5QI / QCI ' + m.qci) : '--'}</div>
          <div class="muted" id="hm-qci-desc">${qciText(m.qci)} ${m.dnn ? '· ' + esc(m.dnn) : ''}</div>
        </div>
        <div class="card">
          <div class="mini-lbl">会话协商速率 (AMBR)</div>
          <div style="font-size:17px;font-weight:800;margin:6px 0;" id="hm-ambr">↓ ${m.ambr_dl_mbps || '--'} / ↑ ${m.ambr_ul_mbps || '--'} Mbps</div>
          <div class="muted">QMI 会话协商上限</div>
        </div>
      </section>

      <section class="card">
        <div class="row-between" style="margin-bottom:8px;">
          <h3 class="sec-title" style="margin:0;">射频信号与载波聚合</h3>
          <button class="icon-btn" id="hm-refresh-btn">同步基带</button>
        </div>
        <div class="grid-2" id="hm-gauges">
          <div class="mini-stat">
            <div class="mini-lbl">RSRP 接收功率</div>
            <div class="mini-val" id="hm-rsrp">${air ? '--' : (m.rsrp ?? '--')} <small>dBm</small></div>
            <div class="bar-track"><div class="bar-fill" id="hm-rsrp-bar" style="width:${air ? 0 : pct(rsrp,-125,-65)}%;background:#10b981;"></div></div>
          </div>
          <div class="mini-stat">
            <div class="mini-lbl">SINR 信噪比</div>
            <div class="mini-val" id="hm-sinr">${air ? '--' : (m.sinr ?? '--')} <small>dB</small></div>
            <div class="bar-track"><div class="bar-fill" id="hm-sinr-bar" style="width:${air ? 0 : pct(sinr,-5,30)}%;background:#38bdf8;"></div></div>
          </div>
          <div class="mini-stat">
            <div class="mini-lbl">RSRQ 接收质量</div>
            <div class="mini-val" id="hm-rsrq">${air ? '--' : (m.rsrq ?? '--')} <small>dB</small></div>
            <div class="bar-track"><div class="bar-fill" style="width:${air ? 0 : pct(rsrq,-20,-3)}%;background:#818cf8;"></div></div>
          </div>
          <div class="mini-stat">
            <div class="mini-lbl">RSSI 接收强度</div>
            <div class="mini-val" id="hm-rssi">${air ? '--' : (m.rssi ?? '--')} <small>dBm</small></div>
            <div class="bar-track"><div class="bar-fill" style="width:${air ? 0 : pct(rssi,-110,-50)}%;background:#a855f7;"></div></div>
          </div>
        </div>
        ${(!air && caChips) ? `<div style="margin-top:10px;display:flex;gap:6px;flex-wrap:wrap;">${caChips}</div>` : ''}
      </section>

      <section class="card">
        <h3 class="sec-title">无线 · 代理 · 电源与温控</h3>
        <div class="grid-3">
          <div class="mini-stat">
            <div class="mini-lbl">Wi-Fi 7</div>
            <div class="mini-val" style="font-size:14px;">${wfTags.length ? wfTags.join(' + ') : '已关闭'}</div>
            <div class="muted">终端 ${(wf.clients || []).length} 台 · ${esc(wiredCli ? (wiredCli.band || wf.usb_protocol || 'USB-CDC-NCM') : (wf.country_code || 'US'))}</div>
          </div>
          <div class="mini-stat">
            <div class="mini-lbl">OpenClash</div>
            <div class="mini-val" style="font-size:14px;color:${prx.running ? '#34d399' : '#94a3b8'};">${prx.running ? '运行中' : '未运行'}</div>
            <div class="muted">${esc((prx.mode || 'rule').toUpperCase())} 模式</div>
          </div>
          <div class="mini-stat">
            <div class="mini-lbl">电源 / 温度</div>
            <div class="mini-val" style="font-size:14px;">${p.battery_pct ?? '--'}% · ${p.power_w ?? 0} W</div>
            <div class="muted">${p.temp_cpu_c ?? '--'}°C / 基带 ${p.temp_mdm_c ?? '--'}°C</div>
          </div>
        </div>
      </section>
    `;

    const refBtn = document.getElementById('hm-refresh-btn');
    if (refBtn) {
      refBtn.onclick = async () => {
        toast('正在同步基带参数...');
        await api('status');
        await pollStatus(true);
        toast('基带参数已更新');
      };
    }
  }

  function patchHomeLive(st) {
    const m = st.modem || {};
    const w = st.wan || {};
    const air = !!st.airplane_mode;
    const setTxt = (id, v) => { const e = document.getElementById(id); if (e) e.textContent = v; };
    setTxt('hm-rat', air ? '飞行模式' : (m.rat || '5G'));
    setTxt('hm-band', air ? '射频已关' : ((m.band || '--') + ' · ' + (m.bandwidth_mhz || 0) + ' MHz'));
    setTxt('hm-pci', air ? 'PCI -- · ARFCN --' : ('PCI ' + (m.pci ?? '--') + ' · ARFCN ' + (m.arfcn ?? '--')));
    setTxt('hm-op', air ? '蜂窝射频已关闭' : (m.operator_zh || '搜索网络中'));
    setTxt('hm-rx', '↓ ' + fmtBps(w.rx_bps));
    setTxt('hm-tx', '↑ ' + fmtBps(w.tx_bps));
    setTxt('hm-rxb', '累计 ' + fmtBytes(w.rx_bytes));
    setTxt('hm-txb', '累计 ' + fmtBytes(w.tx_bytes));
    setTxt('hm-qci', m.qci ? ('5QI / QCI ' + m.qci) : '--');
    setTxt('hm-qci-desc', qciText(m.qci) + (m.dnn ? ' · ' + m.dnn : ''));
    setTxt('hm-ambr', '↓ ' + (m.ambr_dl_mbps || '--') + ' / ↑ ' + (m.ambr_ul_mbps || '--') + ' Mbps');
  }

  // ---------- TAB 2: BASEBAND / NEIGHBORS / LOCKS / IMEI ----------
  function calcLuhn(s14) {
    let sum = 0;
    for (let i = 0; i < 14; i++) {
      let d = Number(s14[i]);
      if (i % 2 === 1) { d *= 2; if (d > 9) d -= 9; }
      sum += d;
    }
    return String((10 - (sum % 10)) % 10);
  }

  function renderNbrListHtml(nd) {
    const allCells = (nd && nd.cells) || [];
    const cells = allCells.filter(c => {
      const sc = c.scope || (c.serving ? 'serving' : 'intra');
      if (nbrFilter === 'inter') return sc === 'serving' || sc === 'inter';
      if (nbrFilter === 'intra') return sc === 'serving' || sc === 'scc' || sc === 'intra_band' || sc === 'intra';
      return true;
    });
    if (!cells.length) {
      const msg = nbrStreaming
        ? (nbrFilter === 'inter'
            ? '连接态下基站未下发跨频段测量，点右上角「全频扫描」即可主动探测全频段异频小区'
            : '正在实时订阅 SDX75 多频段 QSH 测量流 (约 1 秒)...')
        : '实时扫描已暂停';
      return `<div class="muted" style="text-align:center;padding:20px 8px;">${msg}</div>`;
    }
    return cells.map(c => {
      const hasRsrp = (c.rsrp != null);
      const rsrp = hasRsrp ? Number(c.rsrp) : -115;
      const col = rsrp >= -85 ? '#10b981' : (rsrp >= -100 ? '#38bdf8' : (rsrp >= -112 ? '#f59e0b' : '#ef4444'));
      const bStr = String(c.band || '').replace(/^[nB]/i, '');
      const bNum = Number(bStr) || 0;
      const scs = (c.rat === 'LTE') ? 0 : ((['1','2','3','5','7','8','20','25','26','28','66','71'].includes(bStr) || Number(c.arfcn) < 460000) ? 15 : 30);
      const sc = c.scope || (c.serving ? 'serving' : 'intra');
      const scBadge = (sc === 'serving' || c.serving)
        ? '<span class="badge b-green">主服务</span>'
        : (sc === 'scc'
            ? '<span class="badge b-purp">辅载波</span>'
            : (sc === 'inter'
                ? '<span class="badge b-amber">异频段</span>'
                : (sc === 'intra_band'
                    ? '<span class="badge b-blue">异频点</span>'
                    : '<span class="badge b-gray">同频</span>')));
      const am = Number(c.age_ms ?? 0);
      const ageTxt = am >= 60000 ? ((am / 60000).toFixed(1) + 'm') : (am >= 1000 ? ((am / 1000).toFixed(1) + 's') : (am + 'ms'));
      return `
        <div class="nbr-item ${c.serving ? 'serving' : ''}">
          <div class="row-between">
            <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">
              ${scBadge}
              <span class="badge ${c.rat === 'NR5G' ? 'b-purp' : 'b-blue'}">${esc(c.rat)} · ${esc(c.band ? (/^\d+$/.test(String(c.band)) ? ((c.rat === 'LTE' ? 'B' : 'n') + c.band) : c.band) : '--')}</span>
              <b>PCI ${c.pci}</b>
              <span class="muted">频点 ${c.arfcn}</span>
            </div>
            <button class="icon-btn nbr-lock-btn" data-rat="${esc(c.rat)}" data-pci="${c.pci}" data-arfcn="${c.arfcn}" data-scs="${scs}" data-band="${bNum}">锁定</button>
          </div>
          <div class="row-between" style="font-size:12.5px;">
            <span style="font-weight:700;color:${hasRsrp ? col : '#94a3b8'};">${hasRsrp ? ('RSRP ' + rsrp.toFixed(1) + ' dBm') : '辅载波聚合中'}</span>
            <span class="muted">RSRQ ${(c.rsrq != null && c.rsrq > -40) ? Number(c.rsrq).toFixed(1) + ' dB' : '--'} · ${ageTxt}</span>
          </div>
          ${hasRsrp ? `<div class="bar-track"><div class="bar-fill" style="width:${pct(rsrp,-128,-65)}%;background:${col};"></div></div>` : ''}
        </div>
      `;
    }).join('');
  }

  function bindNbrLockBtns() {
    document.querySelectorAll('.nbr-lock-btn').forEach(btn => {
      btn.onclick = async () => {
        const rat = btn.dataset.rat === 'LTE' ? 'LTE' : 'NR5G';
        const pci = Number(btn.dataset.pci);
        const arfcn = Number(btn.dataset.arfcn);
        const scs = Number(btn.dataset.scs || 30);
        const band = Number(btn.dataset.band || 0);
        toast(`正在锁定 ${rat} PCI ${pci} 并触发基带重驻留...`);
        const r = await api('lock_cell', { rat, pci, arfcn, scs, band });
        toast(r.ok ? `已锁定小区 PCI ${pci} (${arfcn})，约 3 秒生效` : '锁小区失败');
        if (r.ok) setTimeout(() => pollStatus(true), 3800);
      };
    });
  }

  function renderCell() {
    const m = (state && state.modem) || {};
    const cl = m.cell_lock || {};
    const main = document.getElementById('main-view');

    const segHtml = `
      <div class="seg-bar">
        <button class="seg-btn ${cellSub === 'nbr' ? 'active' : ''}" data-csub="nbr">邻区监测</button>
        <button class="seg-btn ${cellSub === 'lock' ? 'active' : ''}" data-csub="lock">制式与频段</button>
        <button class="seg-btn ${cellSub === 'imei' ? 'active' : ''}" data-csub="imei">IMEI 配置</button>
      </div>
    `;

    if (cellSub === 'nbr') {
      const sweeping = !!(nbrData && nbrData.sweeping) || (Date.now() < nbrSweepOptimisticUntil);
      const lockBannerHtml = (cl.nr_locked || cl.lte_locked)
        ? `<div id="nbr-lock-banner" style="margin-bottom:10px;padding:8px 12px;border-radius:10px;background:rgba(245,158,11,0.14);border:1px solid rgba(245,158,11,0.38);font-size:12px;color:#fcd34d;font-weight:600;">已锁定物理小区：${cl.nr_locked ? `5G NR PCI ${cl.nr_pci} · 频点 ${cl.nr_arfcn}` : `4G LTE PCI ${cl.lte_pci} · 频点 ${cl.lte_earfcn}`}</div>`
        : `<div id="nbr-lock-banner" style="display:none;"></div>`;
      main.innerHTML = segHtml + `
        <section class="card">
          <div class="row-between" style="margin-bottom:8px;align-items:flex-start;">
            <div>
              <h3 class="sec-title" style="margin:0;">邻区信号监测</h3>
              <div class="muted" id="nbr-meta">实时测量（同频 / 异频 / 辅载波）</div>
            </div>
            <div style="display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end;">
              <button class="btn-primary" style="padding:6px 10px;font-size:12px;" id="nbr-sweep-btn" ${sweeping ? 'disabled' : ''}>${sweeping ? '扫描中...' : '全频扫描'}</button>
              <button class="btn-soft" style="padding:6px 10px;font-size:12px;" id="nbr-toggle-btn">${nbrStreaming ? '暂停' : '启动'}</button>
              <button class="btn-danger" style="padding:6px 10px;font-size:12px;" id="nbr-unlock-btn">解锁</button>
            </div>
          </div>
          ${lockBannerHtml}
          <div style="display:flex;gap:6px;margin-bottom:10px;">
            <button class="btn-soft nbr-flt-btn ${nbrFilter === 'all' ? 'active' : ''}" style="padding:4px 10px;font-size:11.5px;${nbrFilter === 'all' ? 'border-color:#6366f1;color:#a5b4fc;' : ''}" data-flt="all">全部</button>
            <button class="btn-soft nbr-flt-btn ${nbrFilter === 'inter' ? 'active' : ''}" style="padding:4px 10px;font-size:11.5px;${nbrFilter === 'inter' ? 'border-color:#f59e0b;color:#fcd34d;' : ''}" data-flt="inter">异频段</button>
            <button class="btn-soft nbr-flt-btn ${nbrFilter === 'intra' ? 'active' : ''}" style="padding:4px 10px;font-size:11.5px;${nbrFilter === 'intra' ? 'border-color:#38bdf8;color:#7dd3fc;' : ''}" data-flt="intra">同频段</button>
          </div>
          <div id="nbr-list" style="display:flex;flex-direction:column;gap:8px;">
            ${renderNbrListHtml(nbrData)}
          </div>
          <div class="muted" style="margin-top:10px;font-size:11.5px;line-height:1.45;">连接态下为避免异频测量间隙损耗 5G 网速，基站默认仅测量当前频段；点「全频扫描」可主动探测周边全部 4G / 5G 频段（结果保留 10 分钟）。</div>
        </section>
      `;
      const nlist = document.getElementById('nbr-list');
      nlist.onpointerdown = () => { nbrHoldUntil = Date.now() + 900; };
      nlist.onpointerup = () => { nbrHoldUntil = 0; };
      document.getElementById('nbr-sweep-btn').onclick = async () => {
        nbrStreaming = true;
        nbrSweepOptimisticUntil = Date.now() + 4000;
        const sbtn = document.getElementById('nbr-sweep-btn');
        if (sbtn) { sbtn.disabled = true; sbtn.textContent = '扫描中...'; }
        toast('已启动全频段扫描（约 12 秒），完成后自动恢复原制式');
        await api('neighbors_sweep', {});
        pollNeighborsOnce();
      };
      document.getElementById('nbr-toggle-btn').onclick = async () => {
        nbrStreaming = !nbrStreaming;
        if (!nbrStreaming) await api('neighbors', { stop: true });
        renderCell();
      };
      document.getElementById('nbr-unlock-btn').onclick = async () => {
        toast('正在解除物理小区锁定并恢复原网络制式...');
        await api('unlock_cell', {});
        toast('已解除所有小区锁定');
        setTimeout(() => pollStatus(true), 3600);
      };
      document.querySelectorAll('.nbr-flt-btn').forEach(b => {
        b.onclick = () => {
          nbrFilter = b.dataset.flt;
          renderCell();
        };
      });
      bindNbrLockBtns();
      if (nbrStreaming) pollNeighborsOnce();
    } else if (cellSub === 'lock') {
      const curLte = {}, curNr = {};
      String(m.lte_bands || '').split(/[^0-9]+/).forEach(x => { if (x) curLte[Number(x)] = true; });
      String(m.nr_sa_bands || '').split(/[^0-9]+/).forEach(x => { if (x) curNr[Number(x)] = true; });
      const defRat = cl.lte_locked ? 'LTE' : (cl.nr_locked ? 'NR5G' : (String(m.rat || '').includes('4G') ? 'LTE' : 'NR5G'));
      const initArfcn = cl.nr_locked ? cl.nr_arfcn : (cl.lte_locked ? cl.lte_earfcn : (m.arfcn ?? ''));
      const initPci = cl.nr_locked ? cl.nr_pci : (cl.lte_locked ? cl.lte_pci : (m.pci ?? ''));
      const defScs = cl.nr_locked ? Number(cl.nr_scs || 30) : ((Number(initArfcn) >= 100000 && Number(initArfcn) < 460000) ? 15 : 30);

      const hasIntSim = !!(m.has_internal_sim || st.has_internal_sim);
      const hasExtSim = (m.has_external_sim != null) ? !!m.has_external_sim : (st.has_external_sim !== false);
      const curSim = m.current_sim || st.current_sim || 'external';
      const dualSimCardHtml = hasIntSim ? `
        <section class="card">
          <div class="row-between" style="margin-bottom:10px;">
            <h3 class="sec-title" style="margin:0;">双卡数据切换</h3>
            <span class="muted" style="font-size:11.5px;">切换后自动重拨生效</span>
          </div>
          <div class="grid-2">
            <button class="${curSim !== 'internal' ? 'btn-primary' : 'btn-soft'} sim-slot-btn" data-slot="external" ${!hasExtSim ? 'disabled style="opacity:0.55;"' : ''}>
              外插实体卡${!hasExtSim ? ' (未插卡)' : (curSim !== 'internal' ? ' · 当前' : '')}
            </button>
            <button class="${curSim === 'internal' ? 'btn-primary' : 'btn-soft'} sim-slot-btn" data-slot="internal">
              内置贴片卡${curSim === 'internal' ? ' · 当前' : ''}
            </button>
          </div>
        </section>
      ` : '';

      main.innerHTML = segHtml + dualSimCardHtml + `
        <section class="card">
          <div class="row-between" style="margin-bottom:10px;">
            <h3 class="sec-title" style="margin:0;">首选网络制式</h3>
            <button class="btn-danger" style="padding:5px 10px;font-size:12px;" id="btn-reset-locks">恢复默认</button>
          </div>
          <div class="grid-2">
            ${[
              ['5g_4g', '5G / 4G (推荐)'],
              ['auto', '全制式含 3G'],
              ['5g_sa', '仅 5G SA'],
              ['4g_only', '仅 4G LTE']
            ].map(([k, lbl]) => `
              <button class="${(m.mode_pref || '5g_4g') === k ? 'btn-primary' : 'btn-soft'} mode-btn" data-mode="${k}">${lbl}</button>
            `).join('')}
          </div>
        </section>

        <section class="card">
          <h3 class="sec-title">5G NR 频段配置</h3>
          <div class="chip-wrap" id="nr-chips">
            ${NR_BANDS.map(b => `<span class="band-chip ${(Object.keys(curNr).length === 0 || curNr[b]) ? 'on' : ''}" data-b="${b}">n${b}</span>`).join('')}
          </div>
          <h3 class="sec-title" style="margin-top:14px;">4G LTE 频段配置</h3>
          <div class="chip-wrap" id="lte-chips">
            ${LTE_BANDS.map(b => `<span class="band-chip ${(Object.keys(curLte).length === 0 || curLte[b]) ? 'on' : ''}" data-b="${b}">B${b}</span>`).join('')}
          </div>
          <button class="btn-primary full" style="margin-top:14px;" id="btn-save-bands">应用频段配置</button>
          <div class="muted" style="margin-top:10px;font-size:11.5px;line-height:1.45;">仅列国内常用频段并随 SIM 卡策略回显生效项；点「恢复默认」可启用含国际漫游的全部出厂频段。</div>
        </section>

        <section class="card">
          <h3 class="sec-title">物理小区锁定 (PCI + ARFCN)</h3>
          <div class="muted" style="margin-bottom:8px;font-size:12px;">当前驻留：${esc(m.rat || '--')} · ${esc(m.band || '--')} · PCI ${esc(m.pci ?? '--')} · ARFCN ${esc(m.arfcn ?? '--')}${(cl.nr_locked || cl.lte_locked) ? ' · <span style="color:#fcd34d;font-weight:700;">已启用小区锁</span>' : ''}</div>
          <div class="grid-2" style="margin-bottom:8px;">
            <select id="lk-rat" class="ios-select">
              <option value="NR5G" ${defRat === 'NR5G' ? 'selected' : ''}>5G NR (SA)</option>
              <option value="LTE" ${defRat === 'LTE' ? 'selected' : ''}>4G LTE</option>
            </select>
            <select id="lk-scs" class="ios-select">
              <option value="30" ${defScs === 30 ? 'selected' : ''}>SCS 30 kHz (TDD)</option>
              <option value="15" ${defScs === 15 ? 'selected' : ''}>SCS 15 kHz (FDD)</option>
            </select>
          </div>
          <div class="grid-2" style="margin-bottom:10px;">
            <input id="lk-pci" type="number" class="ios-input" placeholder="PCI" value="${initPci}">
            <input id="lk-arfcn" type="number" class="ios-input" placeholder="ARFCN 频点" value="${initArfcn}">
          </div>
          <div class="grid-2">
            <button class="btn-primary" id="btn-do-lock">锁定小区</button>
            <button class="btn-soft" id="btn-do-unlock">解除锁定</button>
          </div>
        </section>
      `;

      const arIn = document.getElementById('lk-arfcn');
      arIn.oninput = () => {
        const v = Number(arIn.value || 0);
        if (v > 0 && v < 100000) document.getElementById('lk-rat').value = 'LTE';
        else if (v >= 100000) {
          document.getElementById('lk-rat').value = 'NR5G';
          document.getElementById('lk-scs').value = (v < 460000) ? '15' : '30';
        }
      };

      document.querySelectorAll('.band-chip').forEach(ch => {
        ch.onclick = () => ch.classList.toggle('on');
      });
      document.querySelectorAll('.sim-slot-btn').forEach(b => {
        b.onclick = async () => {
          const slot = b.dataset.slot;
          if (!slot || slot === curSim) return;
          if (st.airplane_mode) return toast('请先关闭飞行模式再切换数据卡');
          const lbl = (slot === 'internal') ? '内置贴片卡' : '外插实体卡';
          if (!confirm(`确认切换数据卡至「${lbl}」？蜂窝网络将短暂重连。`)) return;
          toast(`正在切换至${lbl}并自动重拨...`);
          const r = await api('set_sim', { slot });
          if (r && r.ok) {
            toast(`已切换至${lbl}，正在等待网络注册...`);
            setTimeout(async () => { await pollStatus(true); renderCell(); }, 3200);
          } else {
            toast('切换失败: ' + ((r && r.error) || '未知错误'));
          }
        };
      });
      document.querySelectorAll('.mode-btn').forEach(b => {
        b.onclick = async () => {
          toast('正在切换网络制式...');
          await api('set_mode', { mode: b.dataset.mode });
          await pollStatus(true);
          renderCell();
          toast('制式切换完成');
        };
      });
      document.getElementById('btn-save-bands').onclick = async () => {
        const nr = Array.from(document.querySelectorAll('#nr-chips .band-chip.on')).map(e => e.dataset.b);
        const lte = Array.from(document.querySelectorAll('#lte-chips .band-chip.on')).map(e => e.dataset.b);
        if (!nr.length && !lte.length) return toast('请至少选择一个频段');
        toast('正在写入频段掩码...');
        const r = await api('set_bands', { lte: lte.join(',') || 'keep', nr_sa: nr.join(',') || 'keep', nr_nsa: nr.join(',') || 'keep' });
        toast(r && r.ok ? '锁频已生效' : ('锁频失败: ' + ((r && r.error) || '未知错误')));
      };
      document.getElementById('btn-do-lock').onclick = async () => {
        const rat = document.getElementById('lk-rat').value;
        const scs = Number(document.getElementById('lk-scs').value);
        const pciStr = document.getElementById('lk-pci').value.trim();
        const pci = Number(pciStr);
        const arfcn = Number(document.getElementById('lk-arfcn').value);
        if (pciStr === '' || !arfcn) return toast('请填写完整的 PCI 与频点 ARFCN');
        toast('正在写入 QMI 小区锁并触发重驻留...');
        const r = await api('lock_cell', { rat, pci, arfcn, scs });
        toast(r.ok ? '小区已锁定，约 3 秒完成驻留切换' : '锁定失败');
        if (r.ok) setTimeout(async () => { await pollStatus(true); renderCell(); }, 4000);
      };
      document.getElementById('btn-do-unlock').onclick = async () => {
        toast('正在解除小区锁定并恢复原制式...');
        await api('unlock_cell', {});
        toast('已解除小区锁定');
        setTimeout(async () => { await pollStatus(true); renderCell(); }, 3600);
      };
      document.getElementById('btn-reset-locks').onclick = async () => {
        toast('正在恢复出厂全频段并解锁...');
        await api('reset_locks', {});
        await pollStatus(true);
        renderCell();
        toast('已恢复默认全频段');
      };
    } else {
      main.innerHTML = segHtml + `
        <section class="card">
          <h3 class="sec-title">设备识别码配置 (IMEI)</h3>
          <div class="muted" style="margin-bottom:4px;">当前设备 IMEI：<b style="color:#fff;font-family:monospace;">${esc(m.imei || '--')}</b></div>
          <div class="muted" style="margin-bottom:12px;">出厂备份 IMEI：<b style="color:#34d399;font-family:monospace;">${esc(m.original_imei || m.imei || '--')}</b></div>
          <input id="im-val" type="text" maxlength="15" class="ios-input" style="font-family:monospace;margin-bottom:10px;" value="${esc(m.imei || '')}" placeholder="输入 14 位或 15 位数字 IMEI">
          <div class="grid-2" style="margin-bottom:10px;">
            <button class="btn-soft" id="im-gen">随机生成 / 校验位</button>
            <button class="btn-primary" id="im-save">写入 IMEI</button>
          </div>
          <button class="btn-danger full" id="im-restore">恢复出厂 IMEI</button>
          <p class="muted" style="margin-top:10px;">说明：写入 NV 完成后，请重启设备以重新向核心网注册生效。</p>
        </section>
      `;
      document.getElementById('im-gen').onclick = () => {
        let base = '86824507';
        for (let i = 0; i < 6; i++) base += Math.floor(Math.random() * 10);
        document.getElementById('im-val').value = base + calcLuhn(base);
      };
      document.getElementById('im-save').onclick = async () => {
        let v = document.getElementById('im-val').value.replace(/\D/g, '');
        if (v.length === 14) v += calcLuhn(v);
        if (v.length !== 15 || calcLuhn(v.slice(0, 14)) !== v[14]) return toast('IMEI 校验位不合法');
        const r = await api('set_imei', { imei: v });
        toast(r.ok ? '写入成功，重启后生效' : '写入失败');
      };
      document.getElementById('im-restore').onclick = async () => {
        const r = await api('restore_imei', {});
        toast(r.ok ? '已恢复原机备份 IMEI' : (r.error || '恢复失败'));
      };
    }

    document.querySelectorAll('[data-csub]').forEach(b => {
      b.onclick = () => {
        cellSub = b.dataset.csub;
        renderCell();
      };
    });
  }

  // ---------- TAB 3: WI-FI 7 ----------
  function renderWifi() {
    const wf = (state && state.wifi) || {};
    const r2 = (wf.radios && wf.radios['2g']) || { enabled: true, ssid: 'ZTE_U60Pro', key: '', channel: 11, htmode: 'EHT40', txpower: 23 };
    const r5 = (wf.radios && wf.radios['5g']) || { enabled: true, ssid: 'ZTE_U60Pro', key: '', channel: 36, htmode: 'EHT80', txpower: 22 };
    const r6 = (wf.radios && wf.radios['6g']) || { enabled: false, ssid: 'ZTE_U60Pro_6G', key: '', channel: 37, htmode: 'EHT320', txpower: 20 };
    const cc = wf.country_code || 'US';

    const bandBlock = (k, title, tag, r, chs, bws) => `
      <section class="card">
        <div class="row-between" style="margin-bottom:10px;">
          <div>
            <div style="display:flex;align-items:center;gap:6px;">
              <b style="font-size:15px;">${title}</b>
              <span class="badge ${r.active ? 'b-green' : 'b-gray'}">${r.active ? tag : '已关闭'}</span>
            </div>
            <div class="muted">${r.active && r.live ? `${r.live.iface} · CH${r.live.channel} (${r.live.width_mhz}MHz)` : '独立开关控制'}</div>
          </div>
          <label class="ios-switch">
            <input type="checkbox" id="wf-en-${k}" ${r.enabled ? 'checked' : ''} data-band="${k}">
            <span class="ios-slider"></span>
          </label>
        </div>
        <div class="grid-2" style="margin-bottom:8px;">
          <input id="wf-ssid-${k}" class="ios-input" value="${esc(r.ssid || '')}" placeholder="SSID 名称">
          <input id="wf-key-${k}" class="ios-input" value="${esc(r.key || '')}" placeholder="密码 (≥8位)">
        </div>
        <div class="grid-3">
          <select id="wf-ch-${k}" class="ios-select">
            ${chs.map(c => `<option value="${c}" ${Number(r.channel) === c ? 'selected' : ''}>CH ${c}</option>`).join('')}
          </select>
          <select id="wf-bw-${k}" class="ios-select">
            ${bws.map(([v, l]) => `<option value="${v}" ${r.htmode === v ? 'selected' : ''}>${l}</option>`).join('')}
          </select>
          <input id="wf-tx-${k}" type="number" min="8" max="26" class="ios-input" value="${r.txpower || 20}" placeholder="dBm">
        </div>
      </section>
    `;

    document.getElementById('main-view').innerHTML = `
      <section class="card">
        <div class="row-between" style="margin-bottom:8px;">
          <span class="badge b-green">FastConnect 7800 · 支持 6 GHz 320 MHz</span>
          <span class="muted">双路 2×2 并发</span>
        </div>
        <label class="mini-lbl" style="display:block;margin-bottom:5px;">国家与地区代码 (Country Code)</label>
        <select id="wf-country" class="ios-select">
          ${[
            ['US', 'US · 美国 (6 GHz 320 MHz)'],
            ['HK', 'HK · 中国香港 (6 GHz + 5 GHz)'],
            ['JP', 'JP · 日本 (6 GHz 320 MHz)'],
            ['TW', 'TW · 中国台湾 (6 GHz)'],
            ['SG', 'SG · 新加坡 (6 GHz)'],
            ['DE', 'DE · 德国 / 欧盟'],
            ['CN', 'CN · 中国大陆 (2.4 GHz / 5 GHz)']
          ].map(([k, l]) => `<option value="${k}" ${cc === k ? 'selected' : ''}>${l}</option>`).join('')}
        </select>
      </section>

      ${bandBlock('2g', '2.4 GHz 频段', '运行中', r2, [1, 6, 11, 13], [['EHT40', '40 MHz'], ['EHT20', '20 MHz']])}
      ${bandBlock('5g', '5 GHz 频段', '运行中', r5, [36, 44, 48, 52, 100, 149, 157, 161], [['EHT160', '160 MHz'], ['EHT80', '80 MHz'], ['EHT40', '40 MHz']])}
      ${bandBlock('6g', '6 GHz 频段', (r6.live && r6.live.width_mhz ? r6.live.width_mhz + ' MHz' : '6 GHz'), r6, [37, 5, 21, 53, 69, 101, 133, 165], [['EHT320', '320 MHz (双频 160 MHz)'], ['EHT160', '160 MHz'], ['EHT80', '80 MHz']])}

      <button class="btn-primary full" id="wf-apply-btn">保存并应用无线设置</button>

      <section class="card" style="margin-top:12px;">
        <div class="row-between" style="margin-bottom:8px;">
          <b style="font-size:15px;">当前已连接终端 (${(wf.clients || []).length} 台)</b>
          ${wf.usb_protocol ? `<span class="badge b-blue">${esc(wf.usb_protocol)}</span>` : ''}
        </div>
        ${(wf.clients || []).length === 0
          ? `<div class="muted">暂无有线或无线终端接入</div>`
          : (wf.clients || []).map(c => {
              const bLbl = c.wired ? ((c.band && c.band !== '有线') ? c.band : (c.usb_proto || wf.usb_protocol || 'USB-CDC-NCM')) : (c.band || 'Wi-Fi');
              const rLbl = c.wired
                ? (c.rate_mbps >= 1000 ? ('USB ' + (c.rate_mbps / 1000) + ' Gbps') : ('USB ' + (c.rate_mbps || 480) + ' Mbps'))
                : ((c.signal_dbm != null ? c.signal_dbm + ' dBm · ' : '') + (c.tx_mbps || 0) + ' Mbps');
              return `<div class="row-between" style="padding:8px 0;border-top:1px solid rgba(148,163,184,0.12);">
                <div>
                  <div style="font-weight:700;font-size:13.5px;">${esc(c.hostname || (c.wired ? (bLbl + ' 终端') : '无线终端'))}</div>
                  <div class="muted" style="font-size:12px;">${esc(c.ip || '--')} · <span style="font-family:monospace;">${esc(c.mac || '--')}</span></div>
                </div>
                <div style="text-align:right;">
                  <span class="badge ${c.wired ? 'b-blue' : 'b-green'}">${esc(bLbl)}</span>
                  <div class="muted" style="font-size:11.5px;margin-top:3px;">${esc(rLbl)}</div>
                </div>
              </div>`;
            }).join('')}
      </section>
    `;

    const repOn = !!(wf.repeater && wf.repeater.enabled && wf.repeater.ssid);
    ['2g', '5g', '6g'].forEach(b => {
      document.getElementById('wf-en-' + b).onchange = async (ev) => {
        const en = ev.target.checked;
        if (repOn && en) {
          ['2g', '5g', '6g'].forEach(ob => {
            if (ob !== b) document.getElementById('wf-en-' + ob).checked = false;
          });
        } else {
          const e2 = document.getElementById('wf-en-2g').checked;
          const e5 = document.getElementById('wf-en-5g').checked;
          const e6 = document.getElementById('wf-en-6g').checked;
          if (e2 && e5 && e6) {
            if (b === '6g') document.getElementById('wf-en-5g').checked = false;
            else document.getElementById('wf-en-6g').checked = false;
          }
        }
        if (b === '6g' && en && document.getElementById('wf-country').value === 'CN') {
          document.getElementById('wf-country').value = 'US';
        }
        ev.target.disabled = true;
        try {
          const res = await api('wifi_toggle', { band: b, enabled: en });
          if (res && res.ok) {
            if (state) state.wifi = res;
            toast((b === '2g' ? '2.4G' : b.toUpperCase()) + ' 已设为' + (en ? '开启' : '关闭') + '，后台正在同步射频');
          } else {
            toast('切换失败: ' + ((res && res.error) || '未知错误'), true);
          }
        } finally {
          ev.target.disabled = false;
        }
      };
    });

    document.getElementById('wf-bw-5g').onchange = (ev) => {
      if (ev.target.value === 'EHT160' && Number(document.getElementById('wf-ch-5g').value) >= 132) {
        document.getElementById('wf-ch-5g').value = '36';
        toast('5G 160MHz 已自动切至 36 信道');
      }
    };

    document.getElementById('wf-apply-btn').onclick = async (ev) => {
      const btn = ev.currentTarget;
      const e2 = document.getElementById('wf-en-2g').checked;
      const e5 = document.getElementById('wf-en-5g').checked;
      const e6 = document.getElementById('wf-en-6g').checked;
      const payload = {
        country_code: document.getElementById('wf-country').value,
        prefer_pair: (e5 && e6) ? '5g_6g' : ((e2 && e6) ? '2g_6g' : '2g_5g'),
        radios: {}
      };
      const origRadios = { '2g': r2, '5g': r5, '6g': r6 };
      ['2g', '5g', '6g'].forEach(k => {
        payload.radios[k] = {
          enabled: document.getElementById('wf-en-' + k).checked,
          ssid: document.getElementById('wf-ssid-' + k).value.trim(),
          key: document.getElementById('wf-key-' + k).value,
          encryption: k === '6g' ? 'sae' : (origRadios[k].encryption || 'sae-mixed'),
          channel: Number(document.getElementById('wf-ch-' + k).value),
          htmode: document.getElementById('wf-bw-' + k).value,
          txpower: Number(document.getElementById('wf-tx-' + k).value)
        };
      });
      btn.disabled = true;
      try {
        const res = await api('wifi_set', payload);
        if (state && res && res.ok) state.wifi = res;
        toast(res.rolled_back ? (res.warning || '已自动回滚') : 'Wi-Fi 7 设置已保存，后台正在应用射频');
        renderWifi();
      } finally {
        btn.disabled = false;
      }
    };
  }

  // ---------- TAB 4: VOICE CALL, SMS & OPENCLASH ----------
  let lastVoiceInCall = false;
  let lastVoiceVmActive = false;
  let lastVmUnread = -1;

  function isVmAudioPlaying() {
    const els = document.querySelectorAll('.vm-audio-el');
    for (let i = 0; i < els.length; i++) {
      if (!els[i].paused && !els[i].ended) return true;
    }
    return false;
  }

  function getMergedVoice() {
    const sv = (state && state.voice) || {};
    const vd = voiceData || {};
    return Object.assign({
      enabled: true,
      ims_registered: false,
      ims_voice_full: false,
      ims_tech: '检测中',
      own_number: '',
      call_state: 'idle',
      call_dir: '',
      remote_number: '',
      call_rat: '',
      call_duration: 0,
      last_error: '',
      muted: false,
      volume: 85,
      sip_enabled: true,
      sip_port: 5060,
      rtp_port: 16384,
      sip_user: '1001',
      sip_pass: '',
      sip_lan_trust: false,
      sip_registered: false,
      sip_peer: '',
      bark_incoming: true,
      bark_missed: true,
      bark_voicemail: true,
      vm_enabled: false,
      vm_ring_sec: 20,
      vm_carrier_num: '',
      vm_active: false,
      vm_phase: 0,
      vm_unread: 0,
      voicemails: [],
      history: []
    }, sv, vd, (sv.call_state ? {
      call_state: sv.call_state,
      call_dir: sv.call_dir,
      remote_number: sv.remote_number,
      call_rat: sv.call_rat,
      call_duration: sv.call_duration,
      muted: sv.muted,
      ims_registered: sv.ims_registered,
      ims_voice_full: sv.ims_voice_full,
      ims_tech: sv.ims_tech,
      sip_registered: sv.sip_registered,
      sip_peer: sv.sip_peer,
      vm_active: sv.vm_active != null ? sv.vm_active : vd.vm_active,
      vm_phase: sv.vm_phase != null ? sv.vm_phase : vd.vm_phase,
      vm_unread: sv.vm_unread != null ? sv.vm_unread : vd.vm_unread,
      last_error: sv.last_error != null ? sv.last_error : vd.last_error
    } : {}));
  }

  function patchVoiceLive(v) {
    if (!v) return;
    const setTxt = (id, t) => { const e = document.getElementById(id); if (e) e.textContent = t; };
    const cst = v.call_state || 'idle';
    const inCall = ['incoming', 'dialing', 'alerting', 'active', 'holding', 'ending'].includes(cst);
    const vmAct = !!v.vm_active;
    const vmUnread = Number(v.vm_unread || 0);
    if (inCall) voiceAudio.sawInCall = true;

    setTxt('vc-ims-badge', !v.enabled ? '已关闭' : (v.ims_voice_full ? 'VoNR / VoLTE 已就绪' : (v.ims_registered ? 'IMS 已注册' : '待机/CS')));
    setTxt('vc-sip-badge', v.sip_registered ? ('SIP 在线 · ' + (v.sip_peer || '')) : 'SIP 话机未注册');
    setTxt('vc-call-title', inCall ? ((v.remote_number || '未知号码') + (v.call_rat ? ' · ' + v.call_rat : '')) : '拨号盘与实时通话');
    setTxt('vc-call-sub', inCall
      ? (callStateLabel(cst, vmAct) + (cst === 'active' ? (' · ' + fmtCallDur(v.call_duration)) : ''))
      : (v.own_number ? ('本机号码：' + v.own_number) : '支持网页直接通话、语音信箱答录、SIP 分机与小屏接听'));

    if (!inCall && cst === 'idle' && voiceAudio.active && voiceAudio.sawInCall && Date.now() > (voiceAudio.dialGuardUntil || 0)) {
      stopWebVoiceAudio(true);
    }

    if (curTab === 'hub' && hubSub === 'voice') {
      if (lastVmUnread >= 0 && vmUnread !== lastVmUnread && !isVmAudioPlaying()) {
        lastVmUnread = vmUnread;
        loadHubData();
        return;
      }
      if ((inCall !== lastVoiceInCall || vmAct !== lastVoiceVmActive) && !isVmAudioPlaying()) {
        lastVoiceInCall = inCall;
        lastVoiceVmActive = vmAct;
        loadHubData();
      }
    }
  }

  function updateCallFloat() {
    const box = document.getElementById('call-float');
    if (!box) return;
    const v = getMergedVoice();
    const cst = v.call_state || 'idle';
    const vmAct = !!v.vm_active;
    const inCall = ['incoming', 'dialing', 'alerting', 'active', 'holding'].includes(cst);
    if (!inCall || (curTab === 'hub' && hubSub === 'voice')) {
      box.classList.add('hidden');
      box.innerHTML = '';
      return;
    }
    box.classList.remove('hidden');
    box.style.borderColor = cst === 'incoming' ? 'rgba(245, 158, 11, 0.7)' : (vmAct ? 'rgba(139, 92, 246, 0.75)' : 'rgba(16, 185, 129, 0.6)');
    box.innerHTML = `
      <div class="row-between" style="margin-bottom:8px;">
        <div>
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
            <span class="badge ${cst === 'incoming' ? 'b-amber' : (vmAct ? 'b-purp' : 'b-green')}">${esc(callStateLabel(cst, vmAct))}</span>
            ${v.call_rat ? `<span class="badge b-blue">${esc(v.call_rat)}</span>` : ''}
            ${cst === 'active' ? `<b style="font-family:monospace;color:#34d399;">${fmtCallDur(v.call_duration)}</b>` : ''}
          </div>
          <div style="font-size:18px;font-weight:800;margin-top:4px;">${esc(v.remote_number || '未知号码')}</div>
        </div>
        <button class="icon-btn" id="cf-goto-btn">拨号盘</button>
      </div>
      <div class="grid-3">
        ${cst === 'incoming'
          ? `<button class="btn-call-green" id="cf-ans-btn" style="padding:9px 8px;font-size:13px;">接听</button>
             <button class="btn-soft" id="cf-vm-btn" style="padding:9px 8px;font-size:13px;">转信箱</button>
             <button class="btn-call-red" id="cf-hup-btn" style="padding:9px 8px;font-size:13px;">拒接</button>`
          : (vmAct
            ? `<button class="btn-call-green" id="cf-ans-btn" style="padding:9px 8px;font-size:13px;">中途接起</button>
               <button class="btn-soft" id="cf-aud-btn" style="padding:9px 8px;font-size:13px;">${voiceAudio.active ? '网页麦已开' : '开网页语音'}</button>
               <button class="btn-call-red" id="cf-hup-btn" style="padding:9px 8px;font-size:13px;">结束留言</button>`
            : `<button class="btn-soft" id="cf-mute-btn" style="padding:9px 8px;font-size:13px;">${v.muted ? '取消静音' : '静音'}</button>
               <button class="btn-soft" id="cf-aud-btn" style="padding:9px 8px;font-size:13px;">${voiceAudio.active ? '网页麦已开' : '开网页语音'}</button>
               <button class="btn-call-red" id="cf-hup-btn" style="padding:9px 8px;font-size:13px;">挂断</button>`)}
      </div>
    `;
    const gotoBtn = document.getElementById('cf-goto-btn');
    if (gotoBtn) gotoBtn.onclick = () => {
      curTab = 'hub';
      hubSub = 'voice';
      document.querySelectorAll('.tab-item').forEach(b => b.classList.toggle('active', b.dataset.tab === 'hub'));
      updateCallFloat();
      renderHub();
      loadHubData();
    };
    const ansBtn = document.getElementById('cf-ans-btn');
    if (ansBtn) ansBtn.onclick = async () => {
      voiceAudio.dialGuardUntil = Date.now() + 6000;
      if (window.isSecureContext) await startWebVoiceAudio();
      voiceAudio.dialGuardUntil = Date.now() + 6000;
      await api('voice_answer', {});
      pollStatus(false);
    };
    const vmBtn = document.getElementById('cf-vm-btn');
    if (vmBtn) vmBtn.onclick = async () => {
      await api('voice_divert_vm', {});
      toast('已转入语音信箱自动答录');
      pollStatus(false);
    };
    const muteBtn = document.getElementById('cf-mute-btn');
    if (muteBtn) muteBtn.onclick = async () => {
      await api('voice_mute', { muted: !v.muted });
      pollStatus(false);
    };
    const audBtn = document.getElementById('cf-aud-btn');
    if (audBtn) audBtn.onclick = () => {
      if (voiceAudio.active) stopWebVoiceAudio(false);
      else startWebVoiceAudio();
    };
    const hupBtn = document.getElementById('cf-hup-btn');
    if (hupBtn) hupBtn.onclick = async () => {
      await api('voice_hangup', {});
      stopWebVoiceAudio(true);
      pollStatus(false);
    };
  }

  function getSmsUnreadCount() {
    if (smsData && smsData.unread_count != null) return Number(smsData.unread_count || 0);
    if (state && state.sms_unread != null) return Number(state.sms_unread || 0);
    if (state && state.modem && state.modem.sms_unread != null) return Number(state.modem.sms_unread || 0);
    return 0;
  }

  function updateHubBadgesLive() {
    const mv = getMergedVoice();
    const vmU = Number(mv.vm_unread || 0);
    const smsU = getSmsUnreadCount();
    const totalU = vmU + smsU;
    const tabBtn = document.querySelector('.tab-item[data-tab="hub"]');
    if (tabBtn) {
      tabBtn.style.position = 'relative';
      let b = document.getElementById('hub-tab-unread');
      if (totalU > 0) {
        if (!b) {
          b = document.createElement('span');
          b.id = 'hub-tab-unread';
          b.style.cssText = 'position:absolute;top:2px;right:14px;padding:0 5px;min-width:16px;height:16px;line-height:16px;border-radius:8px;background:#ef4444;color:#fff;font-size:10px;font-weight:700;text-align:center;';
          tabBtn.appendChild(b);
        }
        b.textContent = totalU > 99 ? '99+' : String(totalU);
      } else if (b) {
        b.remove();
      }
    }
    const smsSeg = document.querySelector('[data-hsub="sms"]');
    if (smsSeg) {
      smsSeg.innerHTML = `短信收发${smsU > 0 ? `<span style="display:inline-block;margin-left:5px;padding:0 6px;min-width:16px;height:16px;line-height:16px;border-radius:8px;background:#ef4444;color:#fff;font-size:11px;font-weight:700;vertical-align:middle;">${smsU > 99 ? '99+' : smsU}</span>` : ''}`;
    }
  }

  async function loadHubData() {
    if (hubSub === 'voice') {
      voiceData = await api('voice_status').catch(() => voiceData || {});
    } else if (hubSub === 'oc') {
      ocData = await api('oc_proxies').catch(() => ({}));
    } else {
      const [smRes, bkRes] = await Promise.all([
        api('sms_list').catch(() => ({})),
        api('bark_status').catch(() => (barkData || {}))
      ]);
      smsData = smRes;
      if (bkRes && bkRes.ok) barkData = bkRes;
      if (smsData && smsData.unread_count != null && state) {
        state.sms_unread = Number(smsData.unread_count || 0);
        lastPolledSmsUnread = state.sms_unread;
      }
    }
    updateHubBadgesLive();
    if (curTab === 'hub' && !(hubSub === 'voice' && isVmAudioPlaying())) renderHub();
  }

  function renderHub() {
    const main = document.getElementById('main-view');
    const mv = getMergedVoice();
    const vmUnreadBadge = Number(mv.vm_unread || 0);
    const smsUnreadBadge = getSmsUnreadCount();
    const seg = `
      <div class="seg-bar">
        <button class="seg-btn ${hubSub === 'voice' ? 'active' : ''}" data-hsub="voice">语音通话${vmUnreadBadge > 0 ? `<span style="display:inline-block;margin-left:5px;padding:0 6px;min-width:16px;height:16px;line-height:16px;border-radius:8px;background:#ef4444;color:#fff;font-size:11px;font-weight:700;vertical-align:middle;">${vmUnreadBadge > 99 ? '99+' : vmUnreadBadge}</span>` : ''}</button>
        <button class="seg-btn ${hubSub === 'sms' ? 'active' : ''}" data-hsub="sms">短信收发${smsUnreadBadge > 0 ? `<span style="display:inline-block;margin-left:5px;padding:0 6px;min-width:16px;height:16px;line-height:16px;border-radius:8px;background:#ef4444;color:#fff;font-size:11px;font-weight:700;vertical-align:middle;">${smsUnreadBadge > 99 ? '99+' : smsUnreadBadge}</span>` : ''}</button>
        <button class="seg-btn ${hubSub === 'oc' ? 'active' : ''}" data-hsub="oc">OpenClash</button>
      </div>
    `;

    if (hubSub === 'voice') {
      const v = mv;
      const cst = v.call_state || 'idle';
      const vmAct = !!v.vm_active;
      const inCall = ['incoming', 'dialing', 'alerting', 'active', 'holding', 'ending'].includes(cst);
      lastVoiceInCall = inCall;
      lastVoiceVmActive = vmAct;
      lastVmUnread = vmUnreadBadge;
      const secOk = !!window.isSecureContext;
      const host = location.hostname || '192.168.0.1';
      const hist = Array.isArray(v.history) ? v.history : [];
      const vms = Array.isArray(v.voicemails) ? v.voicemails : [];
      const ringSec = (v.vm_ring_sec != null) ? Number(v.vm_ring_sec) : 20;
      const keys = [
        ['1', ''], ['2', 'ABC'], ['3', 'DEF'],
        ['4', 'GHI'], ['5', 'JKL'], ['6', 'MNO'],
        ['7', 'PQRS'], ['8', 'TUV'], ['9', 'WXYZ'],
        ['*', '+'], ['0', ' '], ['#', '']
      ];

      main.innerHTML = seg + `
        <section class="card">
          <div class="row-between" style="margin-bottom:8px;">
            <div>
              <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                <b style="font-size:15px;">5G VoNR / VoLTE 语音总开关</b>
                <span class="badge ${!v.enabled ? 'b-gray' : (v.ims_voice_full ? 'b-green' : 'b-amber')}" id="vc-ims-badge">${!v.enabled ? '已关闭' : (v.ims_voice_full ? 'VoNR / VoLTE 已就绪' : (v.ims_registered ? 'IMS 已注册' : '待机/CS'))}</span>
              </div>
              <div class="muted">若插入纯流量物联卡，建议关闭此开关以保持纯数据/仅短信模式</div>
            </div>
            <label class="ios-switch">
              <input type="checkbox" id="vc-master-sw" ${v.enabled ? 'checked' : ''}>
              <span class="ios-slider"></span>
            </label>
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
            <span class="badge ${v.sip_registered ? 'b-blue' : 'b-gray'}" id="vc-sip-badge">${v.sip_registered ? ('SIP 在线 · ' + esc(v.sip_peer || '')) : 'SIP 话机未注册'}</span>
            ${v.own_number ? `<span class="badge b-purp">本机 ${esc(v.own_number)}</span>` : ''}
            <span class="badge ${voiceAudio.active ? 'b-green' : 'b-gray'}">${voiceAudio.active ? '网页麦克风通话中' : '网页音频待机'}</span>
            <span class="badge ${v.vm_enabled ? 'b-green' : 'b-gray'}">${v.vm_enabled ? (ringSec === 0 ? '语音信箱：免打扰直转' : ('语音信箱：' + ringSec + 's 未接自动答录')) : '语音信箱未开启'}</span>
          </div>
          ${!secOk ? `
            <div style="margin-top:10px;padding:10px 12px;border-radius:12px;background:rgba(245,158,11,0.12);border:1px solid rgba(245,158,11,0.35);">
              <div style="font-size:12.5px;color:#fcd34d;margin-bottom:6px;">当前为 HTTP 连接，浏览器限制麦克风权限（仍可控制拨号、收听语音信箱或使用 SIP 话机通话）。</div>
              <button class="btn-primary full" id="vc-go-https" style="padding:8px 12px;font-size:12.5px;">切换至 HTTPS 安全连接（启用网页麦克风对讲）</button>
            </div>
          ` : ''}
        </section>

        <section class="card ${inCall ? 'hero-card' : ''}" id="vc-live-banner">
          <div class="row-between" style="margin-bottom:8px;">
            <div>
              <div style="font-size:17px;font-weight:800;" id="vc-call-title">${inCall ? (esc(v.remote_number || '未知号码') + (v.call_rat ? ' · ' + esc(v.call_rat) : '')) : '拨号盘与实时通话'}</div>
              <div class="muted" id="vc-call-sub">${inCall
                ? (esc(callStateLabel(cst, vmAct)) + (cst === 'active' ? (' · ' + fmtCallDur(v.call_duration)) : ''))
                : (v.own_number ? ('本机号码：' + esc(v.own_number)) : '支持网页直接通话、语音信箱答录、SIP 分机与小屏接听')}</div>
            </div>
            ${secOk ? `<button class="icon-btn" id="vc-ws-aud-btn">${voiceAudio.active ? '关闭网页麦' : '开启网页麦'}</button>` : ''}
          </div>

          ${!inCall && v.last_error ? `
            <div style="margin-bottom:8px;padding:8px 11px;border-radius:10px;background:rgba(239,68,68,0.12);border:1px solid rgba(239,68,68,0.32);color:#fca5a5;font-size:12px;">
              上次呼叫提示：${esc(v.last_error)}
            </div>
          ` : ''}

          ${inCall ? (vmAct ? `
            <div style="margin-bottom:10px;padding:10px 12px;border-radius:12px;background:rgba(139,92,246,0.15);border:1px solid rgba(139,92,246,0.4);">
              <div style="font-size:13px;font-weight:700;color:#ddd6fe;margin-bottom:6px;">语音信箱正在自动接听并录制对方留言...</div>
              <div class="grid-2">
                <button class="btn-call-green" id="vc-ans-btn">中途接起通话</button>
                <button class="btn-call-red" id="vc-hup-btn">结束留言并挂断</button>
              </div>
            </div>
          ` : (cst === 'incoming' ? `
            <div class="grid-2" style="margin-bottom:8px;">
              <button class="btn-call-green" id="vc-ans-btn">接听来电</button>
              <button class="btn-soft" id="vc-divert-vm-btn">转入语音信箱</button>
            </div>
            <div class="grid-2" style="margin-bottom:10px;">
              <button class="btn-soft" id="vc-vol-btn">音量 ${v.volume || 85}%</button>
              <button class="btn-call-red" id="vc-hup-btn">拒接来电</button>
            </div>
          ` : `
            <div class="grid-3" style="margin-bottom:10px;">
              <button class="btn-soft" id="vc-mute-btn">${v.muted ? '取消静音' : '静音麦克风'}</button>
              <button class="btn-soft" id="vc-vol-btn">音量 ${v.volume || 85}%</button>
              <button class="btn-call-red" id="vc-hup-btn">挂断</button>
            </div>
          `)) : ''}

          <div style="display:flex;gap:8px;margin-bottom:6px;">
            <input id="vc-dial-in" class="ios-input" type="tel" value="${esc(dialInput)}" placeholder="输入电话号码 (如 10086)" style="font-size:19px;font-weight:700;letter-spacing:0.5px;text-align:center;">
            <button class="btn-soft" id="vc-bksp-btn" style="flex-shrink:0;padding:10px 14px;">⌫</button>
          </div>

          <div class="dial-grid">
            ${keys.map(([d, sub]) => `
              <button class="dial-key" data-digit="${d}">
                <b>${d}</b>
                <small>${sub || '&nbsp;'}</small>
              </button>
            `).join('')}
          </div>

          ${!inCall ? `
            <div class="${secOk ? 'grid-2' : ''}">
              ${secOk ? `<button class="btn-call-green full" id="vc-dial-web-btn">网页语音呼叫</button>` : ''}
              <button class="${secOk ? 'btn-soft' : 'btn-call-green'} full" id="vc-dial-sip-btn">${secOk ? '仅呼叫 (SIP/测试)' : '发起呼叫'}</button>
            </div>
          ` : ''}
        </section>

        <section class="card">
          <div class="row-between" style="margin-bottom:8px;">
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
              <h3 class="sec-title" style="margin:0;">网页语音信箱 (无人接听自动答录)</h3>
              ${vmUnreadBadge > 0
                ? `<span class="badge b-red">${vmUnreadBadge} 条未读</span>`
                : `<span class="badge ${v.vm_enabled ? 'b-green' : 'b-gray'}">${v.vm_enabled ? '自动答录已开启' : '未开启'}</span>`}
            </div>
            <label class="ios-switch">
              <input type="checkbox" id="vc-vm-en" ${v.vm_enabled ? 'checked' : ''}>
              <span class="ios-slider"></span>
            </label>
          </div>
          <div class="muted" style="margin-bottom:10px;">
            来电超时未接（或点击「转入语音信箱」）时自动接起、播放提示音并在本地录制留言（最长 120 秒，最多保留 30 条）；正常接听或主动拨出的通话不会录音。
          </div>
          <div class="grid-2" style="margin-bottom:8px;">
            <div>
              <div class="mini-lbl" style="margin-bottom:4px;">无人接听转信箱时间</div>
              <select id="vc-vm-ring" class="ios-input" style="font-size:13.5px;">
                <option value="0" ${ringSec === 0 ? 'selected' : ''}>0 秒 (免打扰立即转信箱)</option>
                <option value="15" ${ringSec === 15 ? 'selected' : ''}>响铃 15 秒后转入</option>
                <option value="20" ${ringSec === 20 ? 'selected' : ''}>响铃 20 秒后转入 (推荐)</option>
                <option value="30" ${ringSec === 30 ? 'selected' : ''}>响铃 30 秒后转入</option>
                <option value="45" ${ringSec === 45 ? 'selected' : ''}>响铃 45 秒后转入</option>
              </select>
            </div>
            <div>
              <div class="mini-lbl" style="margin-bottom:4px;">运营商语音信箱号 (选填)</div>
              <div style="display:flex;gap:6px;">
                <input id="vc-vm-cnum" class="ios-input" placeholder="如 10086 / 10016" value="${esc(v.vm_carrier_num || '')}" style="font-size:13.5px;">
                <button class="btn-soft" id="vc-vm-cdial" style="flex-shrink:0;padding:8px 10px;">拨打</button>
              </div>
            </div>
          </div>
          <div class="row-between" style="margin-bottom:10px;">
            <span>收到新语音留言实时推送通知</span>
            <label class="ios-switch"><input type="checkbox" id="vc-bark-vm" ${v.bark_voicemail !== false ? 'checked' : ''}><span class="ios-slider"></span></label>
          </div>
          <button class="btn-primary full" id="vc-save-vm-btn" style="margin-bottom:14px;">保存语音信箱设置</button>

          <div class="row-between" style="padding-top:10px;border-top:1px solid rgba(148,163,184,0.14);margin-bottom:8px;">
            <b style="font-size:14px;">留言收件箱 (${vms.length})</b>
            <div style="display:flex;gap:6px;">
              ${vmUnreadBadge > 0 ? `<button class="icon-btn" id="vc-vm-readall">全部已读</button>` : ''}
              ${vms.length > 0 ? `<button class="icon-btn" id="vc-vm-clear">清空留言</button>` : ''}
            </div>
          </div>
          ${vms.length === 0
            ? `<div class="muted" style="text-align:center;padding:12px 0;">暂无语音留言</div>`
            : vms.map(m => {
                const wavUrl = `${API}?action=voicemail_wav&id=${encodeURIComponent(m.id)}&token=${encodeURIComponent(token)}`;
                const dlUrl = `${wavUrl}&dl=1`;
                return `
                  <div style="padding:10px 12px;margin-bottom:8px;border-radius:12px;background:rgba(15,23,42,0.45);border:1px solid ${m.unread ? 'rgba(239,68,68,0.42)' : 'rgba(148,163,184,0.14)'};">
                    <div class="row-between" style="gap:8px;flex-wrap:wrap;">
                      <div>
                        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                          <span class="badge ${m.unread ? 'b-red' : 'b-gray'} vm-badge-el" data-vmid="${esc(m.id)}">${m.unread ? '新留言' : '已读'}</span>
                          <b style="font-size:14.5px;">${esc(m.number || '未知号码')}</b>
                          ${m.rat ? `<span class="badge b-blue">${esc(m.rat)}</span>` : ''}
                        </div>
                        <div class="muted" style="font-size:11.5px;margin-top:3px;">${esc(m.time || '')} · 时长 ${fmtCallDur(m.duration_sec || 0)}</div>
                      </div>
                      <div style="display:flex;gap:6px;align-items:center;">
                        <button class="icon-btn vc-redial-btn" data-num="${esc(m.number || '')}">回拨</button>
                        <a class="icon-btn" href="${dlUrl}" download style="text-decoration:none;">下载</a>
                        <button class="icon-btn vc-vm-del-btn" data-vmid="${esc(m.id)}" style="color:#f87171;">删除</button>
                      </div>
                    </div>
                    <audio class="vm-audio-el" data-vmid="${esc(m.id)}" data-unread="${m.unread ? '1' : '0'}" controls preload="metadata" src="${wavUrl}" style="width:100%;height:36px;margin-top:8px;"></audio>
                  </div>
                `;
              }).join('')}
        </section>

        <section class="card">
          <div class="row-between" style="margin-bottom:10px;">
            <h3 class="sec-title" style="margin:0;">SIP 标准分机服务 & 来电推送</h3>
            <label class="ios-switch">
              <input type="checkbox" id="vc-sip-en" ${v.sip_enabled ? 'checked' : ''}>
              <span class="ios-slider"></span>
            </label>
          </div>
          <div class="muted" style="margin-bottom:10px;">
            手机安装 <b>Linphone / Groundwire / Zoiper</b> 或电脑 <b>MicroSIP</b> 注册下方分机，即可在局域网或异地组网内像原生电话一样收发来电。
          </div>
          <div class="grid-2" style="margin-bottom:8px;">
            <div>
              <div class="mini-lbl" style="margin-bottom:4px;">SIP 服务器 : 端口</div>
              <input id="vc-sip-srv" class="ios-input" readonly value="${esc(host + ':' + (v.sip_port || 5060))}" style="font-family:monospace;font-size:13.5px;">
            </div>
            <div>
              <div class="mini-lbl" style="margin-bottom:4px;">分机账号 (Username)</div>
              <input id="vc-sip-user" class="ios-input" value="${esc(v.sip_user || '1001')}" style="font-family:monospace;font-size:13.5px;">
            </div>
          </div>
          <div style="margin-bottom:10px;">
            <div class="mini-lbl" style="margin-bottom:4px;">分机密码 (Digest Password)</div>
            <div style="display:flex;gap:6px;">
              <input id="vc-sip-pass" class="ios-input" type="${showSipPass ? 'text' : 'password'}" value="${esc(v.sip_pass || '')}" style="font-family:monospace;font-size:13.5px;">
              <button class="btn-soft" id="vc-pass-eye" style="flex-shrink:0;padding:8px 11px;">${showSipPass ? '隐藏' : '显示'}</button>
              <button class="btn-soft" id="vc-pass-copy" style="flex-shrink:0;padding:8px 11px;">复制</button>
            </div>
          </div>
          <div class="row-between" style="margin-bottom:8px;">
            <span>局域网免密直连 (调试/内网软电话)</span>
            <label class="ios-switch"><input type="checkbox" id="vc-lan-trust" ${v.sip_lan_trust ? 'checked' : ''}><span class="ios-slider"></span></label>
          </div>
          <div class="row-between" style="margin-bottom:8px;">
            <span>来电振铃实时推送通知</span>
            <label class="ios-switch"><input type="checkbox" id="vc-bark-in" ${v.bark_incoming ? 'checked' : ''}><span class="ios-slider"></span></label>
          </div>
          <div class="row-between" style="margin-bottom:12px;">
            <span>未接来电实时推送通知</span>
            <label class="ios-switch"><input type="checkbox" id="vc-bark-miss" ${v.bark_missed ? 'checked' : ''}><span class="ios-slider"></span></label>
          </div>
          <button class="btn-primary full" id="vc-save-cfg-btn">保存 SIP 与通话通知设置</button>
        </section>

        <section class="card">
          <div class="row-between" style="margin-bottom:10px;">
            <h3 class="sec-title" style="margin:0;">最近通话记录 (${hist.length})</h3>
            ${hist.length ? `<button class="icon-btn" id="vc-clr-hist">清空记录</button>` : ''}
          </div>
          ${hist.length === 0
            ? `<div class="muted" style="text-align:center;padding:12px 0;">暂无通话记录</div>`
            : hist.slice(0, 25).map(h => `
                <div class="row-between" style="padding:9px 0;border-bottom:1px solid rgba(148,163,184,0.1);">
                  <div>
                    <div style="display:flex;align-items:center;gap:6px;">
                      <span class="badge ${h.voicemail ? 'b-purp' : (h.missed ? 'b-red' : (h.dir === 'in' ? 'b-green' : 'b-blue'))}">${h.voicemail ? '留言' : (h.missed ? '未接' : (h.dir === 'in' ? '呼入' : '呼出'))}</span>
                      <b>${esc(h.number)}</b>
                      ${h.rat ? `<span class="muted" style="font-size:11px;">${esc(h.rat)}</span>` : ''}
                    </div>
                    <div class="muted" style="font-size:11.5px;margin-top:2px;">${esc(h.time || '')}${h.duration_sec > 0 ? (' · 通话 ' + fmtCallDur(h.duration_sec)) : ''}</div>
                  </div>
                  <button class="icon-btn vc-redial-btn" data-num="${esc(h.number)}">回拨</button>
                </div>
              `).join('')}
        </section>
      `;

      const goHttps = document.getElementById('vc-go-https');
      if (goHttps) goHttps.onclick = () => {
        location.href = 'https://' + location.hostname + location.pathname + location.search + location.hash;
      };

      const dialEl = document.getElementById('vc-dial-in');
      if (dialEl) dialEl.oninput = () => { dialInput = dialEl.value; };
      const bksp = document.getElementById('vc-bksp-btn');
      if (bksp) bksp.onclick = () => {
        dialInput = dialInput.slice(0, -1);
        if (dialEl) dialEl.value = dialInput;
      };
      document.querySelectorAll('.dial-key').forEach(k => {
        k.onclick = async () => {
          const d = k.dataset.digit;
          dialInput += d;
          if (dialEl) dialEl.value = dialInput;
          if (inCall && !vmAct) await api('voice_dtmf', { digit: d });
        };
      });

      const doDial = async (withWebMic, overrideNum) => {
        const num = (overrideNum != null ? overrideNum : (dialInput || (dialEl && dialEl.value) || '')).trim();
        if (!num) return toast('请先输入电话号码', true);
        if (!v.enabled) return toast('请先打开上方语音总开关', true);
        voiceAudio.dialGuardUntil = Date.now() + 6000;
        if (withWebMic) {
          const micOk = await startWebVoiceAudio();
          if (!micOk) {
            voiceAudio.dialGuardUntil = 0;
            return;
          }
        }
        toast('正在呼叫 ' + num + '...');
        const r = await api('voice_dial', { number: num });
        if (!r || !r.ok) {
          voiceAudio.dialGuardUntil = 0;
          if (withWebMic) stopWebVoiceAudio(true);
          toast((r && (r.last_error || r.error)) || '呼叫失败', true);
          await loadHubData();
        } else {
          voiceAudio.dialGuardUntil = Date.now() + 6000;
          await loadHubData();
          pollStatus(false);
        }
      };

      const dwBtn = document.getElementById('vc-dial-web-btn');
      if (dwBtn) dwBtn.onclick = () => doDial(true);
      const dsBtn = document.getElementById('vc-dial-sip-btn');
      if (dsBtn) dsBtn.onclick = () => doDial(false);

      const wsAudBtn = document.getElementById('vc-ws-aud-btn');
      if (wsAudBtn) wsAudBtn.onclick = () => {
        if (voiceAudio.active) stopWebVoiceAudio(false);
        else startWebVoiceAudio();
      };

      const ansBtn = document.getElementById('vc-ans-btn');
      if (ansBtn) ansBtn.onclick = async () => {
        voiceAudio.dialGuardUntil = Date.now() + 6000;
        if (secOk) await startWebVoiceAudio();
        voiceAudio.dialGuardUntil = Date.now() + 6000;
        await api('voice_answer', {});
        await loadHubData();
      };
      const divVmBtn = document.getElementById('vc-divert-vm-btn');
      if (divVmBtn) divVmBtn.onclick = async () => {
        await api('voice_divert_vm', {});
        toast('已将来电转入语音信箱自动答录');
        await loadHubData();
      };
      const hupBtn = document.getElementById('vc-hup-btn');
      if (hupBtn) hupBtn.onclick = async () => {
        await api('voice_hangup', {});
        stopWebVoiceAudio(true);
        setTimeout(loadHubData, 400);
      };
      const muteBtn = document.getElementById('vc-mute-btn');
      if (muteBtn) muteBtn.onclick = async () => {
        await api('voice_mute', { muted: !v.muted });
        await loadHubData();
      };
      const volBtn = document.getElementById('vc-vol-btn');
      if (volBtn) volBtn.onclick = async () => {
        const nextVol = (v.volume >= 100) ? 50 : Math.min(100, (v.volume || 85) + 15);
        await api('voice_volume', { volume: nextVol });
        await loadHubData();
      };

      document.getElementById('vc-master-sw').onchange = async (ev) => {
        const en = ev.target.checked;
        toast(en ? '正在启用 VoNR/VoLTE 语音与 DSP 引擎 (首次切换约需 5-10 秒)...' : '正在关闭语音总开关并恢复纯数据模式...');
        const r = await api('voice_set', { enabled: en });
        if (r && r.ok) voiceData = r;
        await pollStatus(false);
        renderHub();
        toast(en ? '语音通话模块已开启' : '已切换为纯流量/仅短信模式');
      };

      const saveVmCfg = async (showMsg) => {
        const r = await api('voice_set', {
          vm_enabled: document.getElementById('vc-vm-en').checked,
          vm_ring_sec: Number(document.getElementById('vc-vm-ring').value),
          vm_carrier_num: document.getElementById('vc-vm-cnum').value.trim(),
          bark_voicemail: document.getElementById('vc-bark-vm').checked
        });
        if (r && r.ok) {
          voiceData = r;
          if (state && state.voice) state.voice.vm_enabled = r.vm_enabled;
          if (showMsg) toast('语音信箱设置已保存');
          if (!isVmAudioPlaying()) renderHub();
        } else if (showMsg) {
          toast('保存语音信箱设置失败', true);
        }
      };
      document.getElementById('vc-vm-en').onchange = () => saveVmCfg(true);
      document.getElementById('vc-save-vm-btn').onclick = () => saveVmCfg(true);
      const vmCdial = document.getElementById('vc-vm-cdial');
      if (vmCdial) vmCdial.onclick = () => {
        const cnum = document.getElementById('vc-vm-cnum').value.trim();
        if (!cnum) return toast('请先填写运营商语音信箱号码', true);
        dialInput = cnum;
        doDial(secOk, cnum);
      };

      const vmReadAll = document.getElementById('vc-vm-readall');
      if (vmReadAll) vmReadAll.onclick = async () => {
        const r = await api('voice_vm_read', { id: 'all' });
        if (r && r.ok) voiceData = r;
        await pollStatus(false);
        renderHub();
      };
      const vmClear = document.getElementById('vc-vm-clear');
      if (vmClear) vmClear.onclick = async () => {
        const r = await api('voice_vm_delete', { id: 'all' });
        if (r && r.ok) voiceData = r;
        toast('已清空全部语音留言');
        await pollStatus(false);
        renderHub();
      };
      document.querySelectorAll('.vc-vm-del-btn').forEach(btn => {
        btn.onclick = async () => {
          const r = await api('voice_vm_delete', { id: btn.dataset.vmid });
          if (r && r.ok) voiceData = r;
          toast('已删除该条留言');
          await pollStatus(false);
          renderHub();
        };
      });
      document.querySelectorAll('.vm-audio-el').forEach(aud => {
        aud.addEventListener('play', async () => {
          document.querySelectorAll('.vm-audio-el').forEach(other => {
            if (other !== aud && !other.paused) other.pause();
          });
          if (aud.dataset.unread === '1') {
            aud.dataset.unread = '0';
            const id = aud.dataset.vmid;
            const b = document.querySelector(`.vm-badge-el[data-vmid="${CSS.escape ? CSS.escape(id) : id}"]`);
            if (b) {
              b.className = 'badge b-gray vm-badge-el';
              b.textContent = '已读';
            }
            const r = await api('voice_vm_read', { id });
            if (r && r.ok) {
              voiceData = r;
              if (state && state.voice) state.voice.vm_unread = r.vm_unread;
              lastVmUnread = Number(r.vm_unread || 0);
            }
          }
        });
      });

      document.getElementById('vc-pass-eye').onclick = () => {
        showSipPass = !showSipPass;
        renderHub();
      };
      document.getElementById('vc-pass-copy').onclick = () => {
        if (navigator.clipboard && v.sip_pass) navigator.clipboard.writeText(v.sip_pass);
        toast('已复制 SIP 分机密码');
      };
      document.getElementById('vc-save-cfg-btn').onclick = async () => {
        const r = await api('voice_set', {
          enabled: document.getElementById('vc-master-sw').checked,
          sip_enabled: document.getElementById('vc-sip-en').checked,
          sip_user: document.getElementById('vc-sip-user').value.trim() || '1001',
          sip_pass: document.getElementById('vc-sip-pass').value.trim(),
          sip_lan_trust: document.getElementById('vc-lan-trust').checked,
          bark_incoming: document.getElementById('vc-bark-in').checked,
          bark_missed: document.getElementById('vc-bark-miss').checked
        });
        if (r && r.ok) {
          voiceData = r;
          toast('SIP 分机与通话推送设置已保存');
          renderHub();
        } else {
          toast('保存设置失败', true);
        }
      };

      const clrBtn = document.getElementById('vc-clr-hist');
      if (clrBtn) clrBtn.onclick = async () => {
        voiceData = await api('voice_clear_history', {});
        toast('通话记录已清空');
        renderHub();
      };
      document.querySelectorAll('.vc-redial-btn').forEach(b => {
        b.onclick = () => {
          dialInput = b.dataset.num || '';
          renderHub();
          main.scrollTo({ top: 0, behavior: 'smooth' });
        };
      });
    } else if (hubSub === 'oc') {
      const od = ocData || {};
      const prxInfo = (state && state.proxy) || {};
      const running = od.running != null ? od.running : prxInfo.running;
      const mode = od.mode || prxInfo.mode || 'rule';
      const port = od.cn_port || prxInfo.cn_port || 9999;
      const sec = od.secret || prxInfo.secret || '';
      const host = location.hostname || '192.168.0.1';
      const dashUrl = `http://${host}:${port}/ui/#/setup?hostname=${host}&port=${port}&secret=${encodeURIComponent(sec)}`;

      const groups = Object.values(od.proxies || {})
        .filter(p => p && p.type === 'Selector' && Array.isArray(p.all) && (mode === 'global' || p.name !== 'GLOBAL'))
        .sort((a, b) => {
          const rank = (nm) => nm === '默认代理' ? 0 : (nm === 'Proxy' || nm === '节点选择' ? 1 : (nm === 'GLOBAL' ? 99 : 10));
          return rank(a.name) - rank(b.name);
        });

      main.innerHTML = seg + `
        <section class="card">
          <div class="row-between" style="margin-bottom:12px;">
            <div>
              <div style="display:flex;align-items:center;gap:8px;">
                <b style="font-size:15px;">OpenClash (Mihomo)</b>
                <span class="badge ${running ? 'b-green' : 'b-amber'}">${running ? '透明代理运行中' : '未运行'}</span>
              </div>
              <div class="muted">内核 Mihomo v1.19.34 · NFTables TPROXY</div>
            </div>
            <label class="ios-switch">
              <input type="checkbox" id="oc-en-sw" ${running ? 'checked' : ''}>
              <span class="ios-slider"></span>
            </label>
          </div>
          <div class="seg-bar" style="margin-bottom:10px;">
            ${[['rule', '规则分流'], ['global', '全局代理'], ['direct', '全局直连']].map(([m, l]) =>
              `<button class="seg-btn ${mode === m ? 'active' : ''} oc-mode-btn" data-m="${m}">${l}</button>`
            ).join('')}
          </div>
          ${mode === 'direct' ? `<div class="muted" style="margin-bottom:10px;font-size:12.5px;">当前为全局直连模式，所有流量直接经蜂窝 / 中继出口转发，不经过代理节点。</div>` : ''}
          <a href="${dashUrl}" target="_blank" class="btn-soft full" style="text-decoration:none;">打开 Zashboard 控制面板</a>
        </section>

        ${groups.map(g => `
          <section class="card">
            <div class="row-between" style="margin-bottom:10px;">
              <h3 class="sec-title" style="margin:0;">策略组：${esc(g.name)}</h3>
              <button class="icon-btn oc-test-grp" data-nodes="${esc((g.all || []).join('||'))}">测试延迟</button>
            </div>
            <div class="node-grid">
              ${(g.all || []).map(n => {
                const d = delays[n];
                return `
                  <button class="node-card ${g.now === n ? 'selected' : ''} oc-node-btn" data-grp="${esc(g.name)}" data-node="${esc(n)}">
                    <div style="font-weight:700;font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(n)}</div>
                    <div class="muted" style="margin-top:3px;">${d ? (d > 0 ? d + ' ms' : '超时') : (g.now === n ? '当前选中' : '点击切换')}</div>
                  </button>
                `;
              }).join('')}
            </div>
          </section>
        `).join('')}
      `;

      document.getElementById('oc-en-sw').onchange = async (ev) => {
        toast(ev.target.checked ? '正在启动 OpenClash...' : '正在停止 OpenClash...');
        await api('oc_toggle', { enabled: ev.target.checked });
        setTimeout(loadHubData, 3500);
      };
      document.querySelectorAll('.oc-mode-btn').forEach(b => {
        b.onclick = async () => {
          await api('oc_mode', { mode: b.dataset.m });
          toast('已切换为 ' + b.textContent);
          loadHubData();
        };
      });
      document.querySelectorAll('.oc-node-btn').forEach(b => {
        b.onclick = async () => {
          await api('oc_select', { group: b.dataset.grp, node: b.dataset.node });
          toast('已切换节点：' + b.dataset.node);
          loadHubData();
        };
      });
      document.querySelectorAll('.oc-test-grp').forEach(b => {
        b.onclick = async () => {
          const list = (b.dataset.nodes || '').split('||').filter(Boolean);
          toast('正在并发测速...');
          await Promise.all(list.map(async n => {
            const r = await api('oc_delay', { node: n }).catch(() => ({}));
            delays[n] = r.delay || -1;
          }));
          renderHub();
          toast('节点测速完成');
        };
      });
    } else {
      const msgs = (smsData && smsData.messages) || [];
      const unreadCnt = msgs.filter(m => !m.read).length;
      const getMsgKey = (m) => m.key || (m.time ? `sms:${m.id || '0'}:${m.time}` : `sms:${m.id || '0'}`);
      const fmtShortSmsTime = (raw) => {
        if (!raw) return '';
        const s = String(raw).trim();
        if (s.length >= 16 && s[4] === '-') return s.slice(5, 16);
        return s;
      };
      const flatSmsPreview = (raw) => String(raw || '(空短信)').replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();

      const applySmsReadResp = (r, msgToast) => {
        if (r && Array.isArray(r.messages)) {
          smsData = r;
          if (state) state.sms_unread = Number(r.unread_count || 0);
          lastPolledSmsUnread = Number(r.unread_count || 0);
          updateHubBadgesLive();
          renderHub();
        } else {
          loadHubData();
        }
        if (msgToast) toast(msgToast);
      };

      const selMsg = smsSelKey ? msgs.find(m => getMsgKey(m) === smsSelKey) : null;
      if (smsSelKey && !selMsg && smsData) {
        smsSelKey = null;
      }

      if (selMsg) {
        // ---------- SMS DETAIL + REPLY VIEW ----------
        const m = selMsg;
        const unread = !m.read;
        const mkey = getMsgKey(m);
        const sdr = m.sender || '';
        const draftKey = sdr || mkey;
        const savedReply = smsReplyDrafts[draftKey] || '';
        const savedReplyTo = (smsReplyDrafts['__to__:' + draftKey] != null) ? smsReplyDrafts['__to__:' + draftKey] : sdr;

        main.innerHTML = seg + `
          <section class="card" style="padding:13px 15px;">
            <div class="row-between" style="flex-wrap:wrap;gap:8px;">
              <button class="btn-soft" id="sms-back-btn" style="padding:6px 12px;font-size:12.5px;">‹ 返回列表</button>
              <div style="display:flex;gap:7px;align-items:center;">
                <button class="icon-btn" id="sms-detail-toggle-read">${unread ? '标为已读' : '标为未读'}</button>
                <button class="btn-danger" id="sms-detail-del" style="padding:5px 11px;font-size:12px;">删除</button>
              </div>
            </div>
          </section>

          <section class="card" style="${unread ? 'border-left:3.5px solid #3b82f6;' : ''}">
            <div class="row-between" style="align-items:flex-start;margin-bottom:10px;gap:8px;">
              <div style="min-width:0;">
                <div style="display:flex;align-items:center;gap:7px;flex-wrap:wrap;">
                  <b style="font-size:16px;word-break:break-all;">${esc(sdr || '未知号码')}</b>
                  <span style="padding:2px 8px;border-radius:999px;font-size:11px;font-weight:700;${unread ? 'background:#2563eb;color:#fff;' : 'background:rgba(148,163,184,0.18);color:#cbd5e1;'}">${unread ? '未读' : '已读'}</span>
                </div>
                <div class="muted" style="margin-top:3px;font-size:12px;">${esc(m.time || '--')}</div>
              </div>
              <button class="icon-btn" id="sms-copy-full-btn" style="flex-shrink:0;">复制全文</button>
            </div>

            ${m.code ? `
              <div style="margin-bottom:11px;">
                <button class="sms-otp-pill" id="sms-detail-copy-code" data-code="${esc(m.code)}">
                  <span>验证码 ${esc(m.code)}</span>
                  <span style="opacity:0.75;font-weight:600;">· 点击复制</span>
                </button>
              </div>
            ` : ''}

            <div style="padding-top:10px;border-top:1px solid rgba(255,255,255,0.08);font-size:14.5px;line-height:1.65;white-space:pre-wrap;word-break:break-word;color:#f8fafc;">${esc(m.text || '(空短信)')}</div>
          </section>

          <section class="card">
            <div class="row-between" style="margin-bottom:9px;">
              <h3 class="sec-title" style="margin:0;">回复短信</h3>
              <span class="muted" id="sms-reply-cnt" style="margin:0;font-size:11.5px;">${savedReply.length > 0 ? `已输入 ${savedReply.length} 字` : '支持中文与长短信自动分段'}</span>
            </div>
            <div style="display:flex;align-items:center;gap:8px;margin-bottom:8px;">
              <span class="muted" style="margin:0;white-space:nowrap;font-size:12.5px;">收件人</span>
              <input id="sms-reply-to" class="ios-input" style="padding:8px 11px;font-size:15px;" value="${esc(savedReplyTo)}" placeholder="收件号码">
            </div>
            <textarea id="sms-reply-txt" class="ios-input sms-textarea" rows="3" placeholder="输入回复给 ${esc(sdr || '对方')} 的内容...">${esc(savedReply)}</textarea>
            <div style="display:flex;justify-content:flex-end;margin-top:10px;">
              <button class="btn-primary full" id="sms-reply-send-btn">发送回复</button>
            </div>
          </section>
        `;

        document.getElementById('sms-back-btn').onclick = () => {
          smsSelKey = null;
          renderHub();
          main.scrollTop = smsListScrollTop || 0;
        };
        document.getElementById('sms-detail-toggle-read').onclick = async () => {
          const r = await api(unread ? 'sms_read' : 'sms_unread', { target: mkey });
          applySmsReadResp(r, unread ? '已标为已读' : '已标为未读');
        };
        document.getElementById('sms-detail-del').onclick = async () => {
          const ids = (m.ids || [m.id]).join(',');
          smsSelKey = null;
          await api('sms_delete', { ids });
          toast('短信已删除');
          loadHubData();
        };
        document.getElementById('sms-copy-full-btn').onclick = () => {
          if (navigator.clipboard) navigator.clipboard.writeText(m.text || '');
          toast('已复制短信全文');
        };
        const otpBtn = document.getElementById('sms-detail-copy-code');
        if (otpBtn) {
          otpBtn.onclick = () => {
            if (navigator.clipboard) navigator.clipboard.writeText(otpBtn.dataset.code);
            toast('已复制验证码 ' + otpBtn.dataset.code);
          };
        }
        const replyToEl = document.getElementById('sms-reply-to');
        const replyTxtEl = document.getElementById('sms-reply-txt');
        const replyCntEl = document.getElementById('sms-reply-cnt');
        replyToEl.oninput = () => {
          smsReplyDrafts['__to__:' + draftKey] = replyToEl.value;
        };
        replyTxtEl.oninput = () => {
          smsReplyDrafts[draftKey] = replyTxtEl.value;
          const n = replyTxtEl.value.length;
          replyCntEl.textContent = n > 0 ? `已输入 ${n} 字` : '支持中文与长短信自动分段';
        };
        document.getElementById('sms-reply-send-btn').onclick = async () => {
          const number = replyToEl.value.trim();
          const text = replyTxtEl.value.trim();
          if (!number || !text) return toast('请输入收件号码和回复内容');
          const btn = document.getElementById('sms-reply-send-btn');
          btn.disabled = true;
          btn.textContent = '正在发送...';
          const r = await api('sms_send', { number, text });
          btn.disabled = false;
          btn.textContent = '发送回复';
          if (r && r.ok) {
            delete smsReplyDrafts[draftKey];
            replyTxtEl.value = '';
            replyCntEl.textContent = '支持中文与长短信自动分段';
            toast('回复已发送至 ' + number);
          } else {
            toast((r && r.error) ? r.error : '发送失败', true);
          }
        };
      } else {
        // ---------- COMPACT SMS INBOX LIST VIEW ----------
        const bcfg = (barkData && barkData.config) || {};
        const bChs = Array.isArray(barkData && barkData.active_channels) ? barkData.active_channels : [];
        const bLbl = (barkData && barkData.channel_label) || (state && state.bark_channels) || '未配置';
        const pushActive = !!(bcfg.enabled && bChs.length > 0);
        if (!smsPushTab) {
          if (bcfg.wecom_enabled && bcfg.wecom_webhook) smsPushTab = 'wecom';
          else if (bcfg.tg_enabled && bcfg.tg_bot_token) smsPushTab = 'tg';
          else if (bcfg.webhook_enabled && bcfg.webhook_url) smsPushTab = 'webhook';
          else if (bcfg.device_key) smsPushTab = 'bark';
          else smsPushTab = 'wecom';
        }

        main.innerHTML = seg + `
          <section class="card" style="padding:13px 15px;">
            <div class="row-between" style="flex-wrap:wrap;gap:8px;">
              <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                <h3 class="sec-title" style="margin:0;">短信收件箱</h3>
                <span class="badge ${unreadCnt > 0 ? 'b-red' : 'b-green'}" style="${unreadCnt > 0 ? 'background:#ef4444;color:#fff;' : ''}">${unreadCnt > 0 ? `${unreadCnt} 条未读` : (msgs.length > 0 ? `共 ${msgs.length} 条` : '0 条')}</span>
              </div>
              <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">
                <button class="icon-btn" id="sms-compose-toggle">${smsComposeOpen ? '收起发信' : '写短信'}</button>
                <button class="icon-btn" id="sms-pushcfg-toggle" style="${pushActive ? 'border-color:rgba(16,185,129,0.45);color:#6ee7b7;' : ''}">${smsPushCfgOpen ? '收起推送' : (pushActive ? `推送·${esc(bLbl)}` : '消息推送')}</button>
                ${unreadCnt > 0 ? `<button class="icon-btn" id="sms-readall-btn" style="background:rgba(16,185,129,0.2);border-color:rgba(16,185,129,0.4);color:#6ee7b7;">一键全读</button>` : ''}
                <button class="btn-soft" id="sms-reload-btn" style="padding:5px 11px;font-size:12px;">刷新</button>
              </div>
            </div>

            ${smsComposeOpen ? `
              <div style="margin-top:12px;padding-top:12px;border-top:1px solid rgba(255,255,255,0.08);">
                <input id="sms-to" class="ios-input" style="margin-bottom:8px;padding:9px 12px;" value="${esc(smsDraftTo)}" placeholder="收件人号码（如 10086）">
                <textarea id="sms-txt" class="ios-input sms-textarea" rows="3" placeholder="输入短信内容（支持中文与长短信）">${esc(smsDraftBody)}</textarea>
                <div style="display:flex;justify-content:flex-end;margin-top:8px;">
                  <button class="btn-primary full" id="sms-send-btn">发送短信</button>
                </div>
              </div>
            ` : ''}

            ${smsPushCfgOpen ? `
              <div style="margin-top:12px;padding-top:12px;border-top:1px solid rgba(255,255,255,0.08);">
                <div class="row-between" style="margin-bottom:10px;">
                  <div>
                    <b style="font-size:14px;">多通道消息推送</b>
                    <div class="muted" style="font-size:11.5px;">支持企业微信、TG、自定义 curl 链接与 Bark</div>
                  </div>
                  <label class="ios-switch"><input type="checkbox" id="mp-en" ${bcfg.enabled ? 'checked' : ''}><span class="ios-slider"></span></label>
                </div>
                <div class="seg-bar" style="margin-bottom:10px;">
                  ${[['wecom','企业微信'],['tg','TG'],['webhook','curl/Webhook'],['bark','Bark']].map(([k, l]) =>
                    `<button class="seg-btn ${smsPushTab === k ? 'active' : ''} mp-tab-btn" data-ptab="${k}">${l}</button>`
                  ).join('')}
                </div>

                <div style="display:${smsPushTab === 'wecom' ? 'block' : 'none'};margin-bottom:10px;">
                  <div class="row-between" style="margin-bottom:6px;font-size:13px;">
                    <span>启用企业微信机器人</span>
                    <label class="ios-switch"><input type="checkbox" id="mp-wecom-en" ${bcfg.wecom_enabled ? 'checked' : ''}><span class="ios-slider"></span></label>
                  </div>
                  <input id="mp-wecom-url" class="ios-input" style="font-family:monospace;font-size:12.5px;" value="${esc(bcfg.wecom_webhook || '')}" placeholder="粘贴企微机器人 Webhook 链接、Key 或 curl 命令">
                </div>

                <div style="display:${smsPushTab === 'tg' ? 'block' : 'none'};margin-bottom:10px;">
                  <div class="row-between" style="margin-bottom:6px;font-size:13px;">
                    <span>启用 Telegram 机器人</span>
                    <label class="ios-switch"><input type="checkbox" id="mp-tg-en" ${bcfg.tg_enabled ? 'checked' : ''}><span class="ios-slider"></span></label>
                  </div>
                  <input id="mp-tg-token" class="ios-input" style="font-family:monospace;font-size:12.5px;margin-bottom:6px;" value="${esc(bcfg.tg_bot_token || '')}" placeholder="Bot Token (如 123456:ABC...)">
                  <input id="mp-tg-chatid" class="ios-input" style="font-family:monospace;font-size:12.5px;margin-bottom:6px;" value="${esc(bcfg.tg_chat_id || '')}" placeholder="Chat ID (个人或群组 -100...)">
                  <input id="mp-tg-api" class="ios-input" style="font-family:monospace;font-size:12.5px;" value="${esc(bcfg.tg_api_base || 'https://api.telegram.org')}" placeholder="API 地址 (默认 https://api.telegram.org)">
                </div>

                <div style="display:${smsPushTab === 'webhook' ? 'block' : 'none'};margin-bottom:10px;">
                  <div class="row-between" style="margin-bottom:6px;font-size:13px;">
                    <span>启用自定义 curl / Webhook</span>
                    <label class="ios-switch"><input type="checkbox" id="mp-wh-en" ${bcfg.webhook_enabled ? 'checked' : ''}><span class="ios-slider"></span></label>
                  </div>
                  <input id="mp-wh-url" class="ios-input" style="font-family:monospace;font-size:12.5px;margin-bottom:6px;" value="${esc(bcfg.webhook_url || '')}" placeholder="请求 URL 或直接粘贴完整 curl 命令 (兼容钉钉/飞书等)">
                  <div style="display:flex;gap:6px;margin-bottom:6px;">
                    <select id="mp-wh-method" class="ios-select" style="width:92px;padding:7px 8px;">
                      <option value="POST" ${(!bcfg.webhook_method || bcfg.webhook_method === 'POST') ? 'selected' : ''}>POST</option>
                      <option value="GET" ${bcfg.webhook_method === 'GET' ? 'selected' : ''}>GET</option>
                    </select>
                    <input id="mp-wh-headers" class="ios-input" style="font-family:monospace;font-size:12px;flex:1;" value="${esc(bcfg.webhook_headers || '')}" placeholder="可选请求头 Authorization: Bearer ...">
                  </div>
                  <input id="mp-wh-body" class="ios-input" style="font-family:monospace;font-size:12px;" value="${esc(bcfg.webhook_body || '')}" placeholder="请求体模板 (留空自动适配；可用 {text} {title} {body} {code})">
                </div>

                <div style="display:${smsPushTab === 'bark' ? 'block' : 'none'};margin-bottom:10px;">
                  <div class="row-between" style="margin-bottom:6px;font-size:13px;">
                    <span>启用 iOS Bark</span>
                    <label class="ios-switch"><input type="checkbox" id="mp-bark-en" ${bcfg.bark_enabled !== false ? 'checked' : ''}><span class="ios-slider"></span></label>
                  </div>
                  <input id="mp-bark-key" class="ios-input" style="font-family:monospace;font-size:12.5px;margin-bottom:6px;" value="${esc(bcfg.device_key || '')}" placeholder="Bark Device Key 或完整链接">
                  <input id="mp-bark-server" class="ios-input" style="font-family:monospace;font-size:12.5px;" value="${esc(bcfg.server || 'https://api.day.app')}" placeholder="https://api.day.app">
                </div>

                <div class="row-between" style="margin-bottom:7px;font-size:12.5px;">
                  <span>短信转发成功后本机自动已读</span>
                  <label class="ios-switch"><input type="checkbox" id="mp-read-sms" ${bcfg.auto_read_sms ? 'checked' : ''}><span class="ios-slider"></span></label>
                </div>
                <div class="row-between" style="margin-bottom:10px;font-size:12.5px;">
                  <span>未接来电转发成功后不再提示未读</span>
                  <label class="ios-switch"><input type="checkbox" id="mp-read-mc" ${bcfg.auto_read_missed_call ? 'checked' : ''}><span class="ios-slider"></span></label>
                </div>
                <div class="grid-2">
                  <button class="btn-soft" id="mp-test-btn">发送测试通知</button>
                  <button class="btn-primary" id="mp-save-btn">保存推送配置</button>
                </div>
              </div>
            ` : ''}
          </section>

          ${msgs.length === 0 ? `<div class="card muted" style="text-align:center;padding:22px 16px;">收件箱暂无短信</div>` : `
            <div class="sms-compact-list">
              ${msgs.map(m => {
                const unread = !m.read;
                const mkey = getMsgKey(m);
                return `
                  <div class="sms-row-card ${unread ? 'unread' : ''}" data-key="${esc(mkey)}" data-unread="${unread ? '1' : '0'}">
                    <div class="sms-row-top">
                      <div class="sms-row-sender">
                        ${unread ? `<span class="sms-unread-dot"></span>` : ''}
                        <span class="sms-sender-txt">${esc(m.sender || '未知号码')}</span>
                      </div>
                      <div class="sms-row-meta">
                        <span class="sms-time-short">${esc(fmtShortSmsTime(m.time))}</span>
                        ${unread ? `<button class="sms-mark-btn sms-row-mark-read" data-key="${esc(mkey)}">标为已读</button>` : ''}
                        <span class="sms-chev">›</span>
                      </div>
                    </div>
                    <div class="sms-snip">${esc(flatSmsPreview(m.text))}</div>
                  </div>
                `;
              }).join('')}
            </div>
          `}
        `;

        document.getElementById('sms-compose-toggle').onclick = () => {
          smsComposeOpen = !smsComposeOpen;
          if (smsComposeOpen) smsPushCfgOpen = false;
          renderHub();
        };
        document.getElementById('sms-pushcfg-toggle').onclick = async () => {
          smsPushCfgOpen = !smsPushCfgOpen;
          if (smsPushCfgOpen) {
            smsComposeOpen = false;
            if (!barkData) barkData = await api('bark_status').catch(() => ({}));
          }
          renderHub();
        };
        if (smsPushCfgOpen) {
          const collectMp = () => {
            const g = (id) => document.getElementById(id);
            const wcUrl = (g('mp-wecom-url').value || '').trim();
            const tgTok = (g('mp-tg-token').value || '').trim();
            const tgCid = (g('mp-tg-chatid').value || '').trim();
            const whUrl = (g('mp-wh-url').value || '').trim();
            const bkKey = (g('mp-bark-key').value || '').trim();
            return {
              enabled: g('mp-en').checked,
              wecom_enabled: g('mp-wecom-en').checked || (smsPushTab === 'wecom' && !!wcUrl),
              wecom_webhook: wcUrl,
              tg_enabled: g('mp-tg-en').checked || (smsPushTab === 'tg' && !!tgTok && !!tgCid),
              tg_bot_token: tgTok,
              tg_chat_id: tgCid,
              tg_api_base: (g('mp-tg-api').value || 'https://api.telegram.org').trim(),
              webhook_enabled: g('mp-wh-en').checked || (smsPushTab === 'webhook' && !!whUrl),
              webhook_url: whUrl,
              webhook_method: g('mp-wh-method').value || 'POST',
              webhook_headers: (g('mp-wh-headers').value || '').trim(),
              webhook_body: (g('mp-wh-body').value || '').trim(),
              bark_enabled: g('mp-bark-en').checked || (smsPushTab === 'bark' && !!bkKey),
              device_key: bkKey,
              server: (g('mp-bark-server').value || 'https://api.day.app').trim(),
              auto_read_sms: g('mp-read-sms').checked,
              auto_read_missed_call: g('mp-read-mc').checked
            };
          };
          document.querySelectorAll('.mp-tab-btn').forEach(tb => {
            tb.onclick = () => {
              if (!barkData) barkData = { ok: true, config: {} };
              barkData.config = Object.assign({}, barkData.config || {}, collectMp());
              smsPushTab = tb.dataset.ptab;
              renderHub();
            };
          });
          document.getElementById('mp-test-btn').onclick = async () => {
            const payload = collectMp();
            const btn = document.getElementById('mp-test-btn');
            btn.disabled = true;
            btn.textContent = '发送中...';
            const r = await api('bark_test', payload).catch(() => ({}));
            btn.disabled = false;
            btn.textContent = '发送测试通知';
            if (r && r.ok) toast('测试通知发送成功 (' + (r.channel || 'OK') + ')');
            else toast('测试失败：' + ((r && (r.message || r.error)) || '请检查参数'), true);
          };
          document.getElementById('mp-save-btn').onclick = async () => {
            const payload = collectMp();
            const r = await api('bark_set', payload).catch(() => ({}));
            if (r && r.ok) {
              barkData = r;
              toast(payload.enabled ? ('推送已保存并启用 (' + (r.channel_label || '') + ')') : '推送配置已保存');
              await pollStatus(true);
            } else {
              toast('保存失败：' + ((r && r.error) || '未知错误'), true);
            }
          };
        }
        const raBtn = document.getElementById('sms-readall-btn');
        if (raBtn) {
          raBtn.onclick = async () => {
            const r = await api('sms_read', { target: 'all' });
            applySmsReadResp(r, '已将全部短信标为已读');
          };
        }
        document.getElementById('sms-reload-btn').onclick = () => loadHubData();

        if (smsComposeOpen) {
          const toEl = document.getElementById('sms-to');
          const txtEl = document.getElementById('sms-txt');
          toEl.oninput = () => { smsDraftTo = toEl.value; };
          txtEl.oninput = () => { smsDraftBody = txtEl.value; };
          document.getElementById('sms-send-btn').onclick = async () => {
            const number = toEl.value.trim();
            const text = txtEl.value.trim();
            if (!number || !text) return toast('请输入收件号码和短信内容');
            const sbtn = document.getElementById('sms-send-btn');
            sbtn.disabled = true;
            sbtn.textContent = '正在发送...';
            const r = await api('sms_send', { number, text });
            sbtn.disabled = false;
            sbtn.textContent = '发送短信';
            if (r && r.ok) {
              smsDraftBody = '';
              smsComposeOpen = false;
              toast('短信发送成功');
              renderHub();
            } else {
              toast((r && r.error) ? r.error : '发送失败', true);
            }
          };
        }

        document.querySelectorAll('.sms-row-mark-read').forEach(b => {
          b.onclick = async (ev) => {
            ev.stopPropagation();
            smsListScrollTop = main.scrollTop;
            const r = await api('sms_read', { target: b.dataset.key });
            applySmsReadResp(r, '已标为已读');
            main.scrollTop = smsListScrollTop;
          };
        });

        document.querySelectorAll('.sms-row-card').forEach(card => {
          card.onclick = async (ev) => {
            if (ev.target && ev.target.closest && ev.target.closest('button')) return;
            smsListScrollTop = main.scrollTop;
            smsSelKey = card.dataset.key;
            if (card.dataset.unread === '1') {
              // Optimistically mark read in local view immediately and sync backend
              const found = msgs.find(it => getMsgKey(it) === card.dataset.key);
              if (found) found.read = true;
              if (smsData) smsData.unread_count = Math.max(0, Number(smsData.unread_count || 1) - 1);
              if (state) state.sms_unread = smsData ? smsData.unread_count : 0;
              lastPolledSmsUnread = state ? state.sms_unread : 0;
              updateHubBadgesLive();
              renderHub();
              main.scrollTop = 0;
              const r = await api('sms_read', { target: card.dataset.key }).catch(() => null);
              if (r && Array.isArray(r.messages)) {
                smsData = r;
                if (state) state.sms_unread = Number(r.unread_count || 0);
                lastPolledSmsUnread = Number(r.unread_count || 0);
                updateHubBadgesLive();
              }
            } else {
              renderHub();
              main.scrollTop = 0;
            }
          };
        });
      }
    }

    document.querySelectorAll('[data-hsub]').forEach(b => {
      b.onclick = () => {
        if (b.dataset.hsub === 'sms' && hubSub === 'sms' && smsSelKey) {
          smsSelKey = null;
          renderHub();
          main.scrollTop = smsListScrollTop || 0;
          return;
        }
        hubSub = b.dataset.hsub;
        renderHub();
        loadHubData();
      };
    });
  }

  // ---------- TAB 5: SCREEN, POWER & SYSTEM ----------
  let cachedCustomThemes = null;
  function renderSys() {
    const sys = (state && state.system) || {};
    const p = (state && state.power) || {};
    const scr = sys.screen || { brightness: 65, timeout_sec: 60, lock_enabled: false, dt2w: true, theme: 0 };
    const rcm = Number((p.rev_chg_mode ?? p.reverse_charge_mode) || 0);
    const chgSusp = !!(p.chg_suspend ?? p.charge_suspend);
    const curTheme = Number(scr.theme || 0);
    const baseThemes = [
      [0, '地球 · 深空'],
      [1, '极光 · 星云'],
      [2, '曜石 · 纯黑'],
      [3, '凝霜 · 浅色']
    ];
    const allThemes = baseThemes.concat(
      Array.isArray(cachedCustomThemes)
        ? cachedCustomThemes.map((ct, idx) => [4 + idx, `${ct.name || ('自制 ' + (idx + 1))} (自制)`])
        : []
    );
    if (cachedCustomThemes === null) {
      cachedCustomThemes = [];
      api('theme_list').then(r => {
        if (r && r.ok && Array.isArray(r.custom_themes)) {
          cachedCustomThemes = r.custom_themes;
          if (curTab === 'sys') renderSys();
        }
      }).catch(() => {});
    }

    document.getElementById('main-view').innerHTML = `
      <section class="card">
        <div class="row-between" style="margin-bottom:8px;">
          <h3 class="sec-title" style="margin:0;">电源与反向供电</h3>
          <span class="badge ${rcm > 0 ? 'b-amber' : 'b-gray'}">${rcm === 2 ? '18W 快充' : (rcm === 1 ? '供电+供网' : '反向供电关闭')}</span>
        </div>
        <div class="seg-bar" style="margin-bottom:8px;">
          ${[[0, '关闭'], [1, '供电+供网'], [2, '18W 快充']].map(([v, l]) =>
            `<button class="seg-btn ${rcm === v ? 'active' : ''} rc-mode-btn" data-rcm="${v}">${l}</button>`
          ).join('')}
        </div>
        <div class="muted" style="margin-bottom:10px;">
          ${rcm === 2
            ? '启用 18W 快充芯片供电（仅对外充电，暂停 USB 有线网络）'
            : (rcm === 1
                ? '为外部设备供电，同时提供 USB 有线网络共享'
                : '仅受电并提供 USB 有线网络，不对外供电')}
        </div>
        <div class="row-between" style="margin-bottom:10px;">
          <span>电池健康度 / 循环次数</span>
          <b style="font-size:13px;">${p.soh_pct ?? 100}% · ${p.cycle_count ?? 0} 次</b>
        </div>
        <div class="row-between">
          <span>旁路直供</span>
          <label class="ios-switch"><input type="checkbox" id="pwr-bypass" ${chgSusp ? 'checked' : ''}><span class="ios-slider"></span></label>
        </div>
      </section>

      <section class="card">
        <div class="row-between" style="margin-bottom:10px;">
          <h3 class="sec-title" style="margin:0;">机身触控屏设置 (320×480)</h3>
          <a href="/cgi-bin/luci/admin/modem/screen" style="font-size:12px;color:#60a5fa;text-decoration:none;">主题制作工作台 ›</a>
        </div>
        <div class="row-between" style="margin-bottom:12px;">
          <span>机身小屏幕主题</span>
          <select id="sc-theme" class="ios-select" style="width:168px;padding:6px 10px;">
            ${allThemes.map(([v, l]) =>
              `<option value="${v}" ${curTheme === v ? 'selected' : ''}>${esc(l)}</option>`
            ).join('')}
          </select>
        </div>
        <div class="row-between" style="margin-bottom:6px;">
          <span>屏幕背光亮度</span>
          <b id="sc-br-lbl">${scr.brightness}%</b>
        </div>
        <input id="sc-br" type="range" min="5" max="100" value="${scr.brightness}" style="width:100%;margin-bottom:12px;">
        <div class="row-between" style="margin-bottom:12px;">
          <span>自动息屏时间</span>
          <select id="sc-to" class="ios-select" style="width:140px;padding:6px 10px;">
            ${[[15,'15 秒'],[30,'30 秒'],[60,'1 分钟'],[120,'2 分钟'],[0,'保持常亮']].map(([v,l]) =>
              `<option value="${v}" ${Number(scr.timeout_sec) === v ? 'selected' : ''}>${l}</option>`
            ).join('')}
          </select>
        </div>
        <div class="row-between" style="margin-bottom:10px;">
          <span>启用 4 位数字锁屏密码</span>
          <label class="ios-switch"><input type="checkbox" id="sc-lk" ${scr.lock_enabled ? 'checked' : ''}><span class="ios-slider"></span></label>
        </div>
        <div class="row-between" style="margin-bottom:10px;">
          <span>锁屏密码 (PIN)</span>
          <input id="sc-pin" class="ios-input" type="text" inputmode="numeric" maxlength="4" value="${esc(scr.pin || '0000')}" style="width:110px;text-align:center;font-family:monospace;letter-spacing:3px;font-weight:700;">
        </div>
        <div class="row-between" style="margin-bottom:12px;">
          <span>息屏双击唤醒</span>
          <label class="ios-switch"><input type="checkbox" id="sc-dt" ${scr.dt2w ? 'checked' : ''}><span class="ios-slider"></span></label>
        </div>
        <button class="btn-primary full" id="sc-save-btn">保存屏幕设置</button>
      </section>

      <section class="card">
        <h3 class="sec-title">系统状态与电源控制</h3>
        <div class="muted" style="line-height:1.8;">
          系统版本：<b>${esc(sys.openwrt_version || 'OpenWrt 25.12.6')}</b><br>
          内核版本：<b>${esc(sys.kernel || '5.15.194-perf')}</b> (${esc(sys.boot_mode || 'persistent')})<br>
          运行时长：<b>${fmtUptime(sys.uptime_sec)}</b> · CPU 负载 <b>${sys.cpu_pct ?? 0}%</b><br>
          可用内存：<b>${sys.mem_avail_mb ?? '--'} MB</b> / ${sys.mem_total_mb ?? '--'} MB
        </div>
        <div class="grid-2" style="margin-top:12px;">
          <a href="/cgi-bin/luci" class="btn-soft" style="text-decoration:none;">打开 LuCI 后台</a>
          <button class="btn-danger" id="sys-reboot-btn">重启设备</button>
        </div>
      </section>

      <section class="card">
        <h3 class="sec-title">基带 AT 命令终端</h3>
        <div style="display:flex;gap:8px;margin-bottom:8px;">
          <input id="sys-at-in" class="ios-input" style="font-family:monospace;" value="ATI">
          <button class="btn-primary" id="sys-at-btn" style="flex-shrink:0;">发送</button>
        </div>
        <pre id="sys-at-out" style="margin:0;padding:10px;border-radius:10px;background:#090d16;font-size:12px;overflow-x:auto;color:#cbd5e1;">输入 AT 命令后点击发送执行...</pre>
      </section>
    `;

    document.querySelectorAll('.rc-mode-btn').forEach(btn => {
      btn.onclick = async () => {
        const mode = Number(btn.dataset.rcm);
        const r = await api('reverse_charge', { mode });
        if (r && r.ok) {
          await pollStatus(true);
          toast(mode === 2 ? '反向供电：18W 快充模式' : (mode === 1 ? '反向供电：供电与 USB 网络' : '反向供电：已关闭'));
        } else {
          toast((r && r.error) || '切换反向供电模式失败', true);
        }
      };
    });
    document.getElementById('pwr-bypass').onchange = async (ev) => {
      const enabled = ev.target.checked;
      const r = await api('charge_suspend', { enabled });
      if (r && r.ok) {
        await pollStatus(true);
        toast(enabled ? '已启用充电保护（旁路直供）' : '已恢复电池正常充电');
      } else {
        ev.target.checked = !enabled;
        toast((r && r.error) || '切换充电保护失败', true);
      }
    };

    const brEl = document.getElementById('sc-br');
    brEl.oninput = () => { document.getElementById('sc-br-lbl').textContent = brEl.value + '%'; };
    const thEl = document.getElementById('sc-theme');
    if (thEl) {
      thEl.onchange = async () => {
        const nextTheme = Number(thEl.value);
        await api('screen_set', { theme: nextTheme });
        await pollStatus(true);
        toast('已切换机身小屏幕主题');
      };
    }
    document.getElementById('sc-save-btn').onclick = async () => {
      const pinVal = (document.getElementById('sc-pin').value || '').trim();
      if (!/^\d{4}$/.test(pinVal)) {
        toast('锁屏密码必须为 4 位数字');
        return;
      }
      await api('screen_set', {
        theme: Number(document.getElementById('sc-theme').value),
        brightness: Number(brEl.value),
        timeout_sec: Number(document.getElementById('sc-to').value),
        lock_enabled: document.getElementById('sc-lk').checked,
        dt2w: document.getElementById('sc-dt').checked,
        pin: pinVal
      });
      toast('机身屏幕与锁屏密码已生效');
    };
    document.getElementById('sys-at-btn').onclick = async () => {
      const cmd = document.getElementById('sys-at-in').value.trim();
      const pre = document.getElementById('sys-at-out');
      pre.textContent = '执行中...';
      const r = await api('at', { cmd });
      pre.textContent = r.response || r.error || '无返回';
    };
    document.getElementById('sys-reboot-btn').onclick = () => {
      const sh = document.getElementById('sheet-modal');
      document.getElementById('sheet-body').innerHTML = `
        <h3 style="margin-top:0;">确认重启 U60 Pro？</h3>
        <p class="muted">设备将在约 35 秒内重启回到 OpenWrt 25.12 并自动恢复 5G 与 OpenClash。</p>
        <div class="grid-2" style="margin-top:14px;">
          <button class="btn-soft" id="rb-cancel">取消</button>
          <button class="btn-danger" id="rb-ok">确认重启</button>
        </div>
      `;
      sh.classList.remove('hidden');
      document.getElementById('rb-cancel').onclick = () => sh.classList.add('hidden');
      document.getElementById('rb-ok').onclick = async () => {
        sh.classList.add('hidden');
        await api('reboot', {});
        toast('正在重启设备...');
      };
    };
  }

  // ---------- QR SHEET ----------
  document.getElementById('btn-qr-open').onclick = async () => {
    const q = await api('wifi_qr').catch(() => null);
    if (!q || !q.rows) return;
    const n = q.rows.length;
    const px = 6;
    const pad = 3 * px;
    const sz = n * px + pad * 2;
    let paths = '';
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        if (q.rows[y][x] === '1') {
          paths += `M${pad + x * px},${pad + y * px}h${px}v${px}h-${px}z`;
        }
      }
    }
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${sz}" height="${sz}" style="border-radius:14px;"><rect width="${sz}" height="${sz}" fill="#fff"/><path fill="#0f172a" d="${paths}"/></svg>`;
    const modal = document.getElementById('sheet-modal');
    document.getElementById('sheet-body').innerHTML = `
      <h3 style="margin:0 0 6px;">扫码连接 Wi-Fi 7</h3>
      <div class="muted" style="margin-bottom:12px;">SSID: <b style="color:#fff;">${esc(q.ssid)}</b></div>
      <div style="display:flex;justify-content:center;margin-bottom:14px;">${svg}</div>
      <button class="btn-primary full" id="qr-close-btn">完成</button>
    `;
    modal.classList.remove('hidden');
    document.getElementById('qr-close-btn').onclick = () => modal.classList.add('hidden');
  };

  // ---------- POLLING & NAVIGATION ----------
  async function pollStatus(forceRender) {
    try {
      const st = await api('status');
      const first = !state;
      state = st;
      const curSmsUnread = Number((st.sms_unread ?? (st.modem && st.modem.sms_unread)) || 0);
      const curSmsCount = Number((st.modem && st.modem.sms_count) || 0);
      const curSmsTime = st.sms_latest_time || '';
      const smsChanged = (!first && (curSmsUnread !== lastPolledSmsUnread || curSmsCount !== lastPolledSmsCount || curSmsTime !== lastPolledSmsTime));
      lastPolledSmsUnread = curSmsUnread;
      lastPolledSmsCount = curSmsCount;
      lastPolledSmsTime = curSmsTime;
      if (smsChanged && smsData) {
        smsData.unread_count = curSmsUnread;
      }

      updateHeader(st);
      updateCallFloat();
      updateHubBadgesLive();
      if (first || forceRender) {
        renderActiveTab();
      } else if (curTab === 'home') {
        patchHomeLive(st);
      } else if (curTab === 'hub' && hubSub === 'voice') {
        patchVoiceLive(getMergedVoice());
      } else if (curTab === 'hub' && hubSub === 'sms' && smsChanged) {
        const ae = document.activeElement;
        const isTypingSms = ae && (['sms-reply-txt', 'sms-reply-to', 'sms-txt', 'sms-to'].includes(ae.id) || /^mp-/.test(ae.id || ''));
        if (!isTypingSms && !smsPushCfgOpen) {
          loadHubData();
        }
      }
    } catch (e) {}
  }

  async function pollNeighborsOnce() {
    if (curTab !== 'cell' || cellSub !== 'nbr' || !nbrStreaming) return;
    try {
      nbrData = await api('neighbors');
      if (nbrData && nbrData.sweeping) nbrSweepOptimisticUntil = 0;
      const isSw = !!(nbrData && nbrData.sweeping) || (Date.now() < nbrSweepOptimisticUntil);
      const box = document.getElementById('nbr-list');
      const meta = document.getElementById('nbr-meta');
      if (box && Date.now() >= nbrHoldUntil) {
        box.innerHTML = renderNbrListHtml(nbrData);
        bindNbrLockBtns();
      }
      if (meta && nbrData) {
        if (isSw) {
          meta.textContent = (nbrData && nbrData.sweep_step) || '正在启动全频段深度扫频...';
        } else {
          const ic = nbrData.inter_count ?? 0;
          const ib = nbrData.intra_band_count ?? 0;
          const sc = nbrData.scc_count ?? 0;
          const nc = nbrData.intra_count ?? 0;
          meta.textContent = `异频段 ${ic} · 异频点 ${ib} · 辅载波 ${sc} · 同频 ${nc}`;
        }
      }
      const sbtn = document.getElementById('nbr-sweep-btn');
      if (sbtn && nbrData) {
        sbtn.disabled = isSw;
        sbtn.textContent = isSw ? '扫描中...' : '全频扫描';
      }
    } catch (e) {}
  }

  function renderActiveTab() {
    if (curTab === 'home') renderHome();
    else if (curTab === 'cell') renderCell();
    else if (curTab === 'wifi') renderWifi();
    else if (curTab === 'hub') { renderHub(); loadHubData(); }
    else if (curTab === 'sys') renderSys();
  }

  document.querySelectorAll('.tab-item').forEach(btn => {
    btn.onclick = () => {
      document.querySelectorAll('.tab-item').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      curTab = btn.dataset.tab;
      renderActiveTab();
    };
  });

  document.getElementById('login-form').onsubmit = async (ev) => {
    ev.preventDefault();
    const username = document.getElementById('login-user').value.trim() || 'admin';
    const password = document.getElementById('login-pass').value;
    const errEl = document.getElementById('login-err');
    errEl.textContent = '';
    try {
      const r = await fetch(API + '?action=login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ action: 'login', username, password })
      });
      const j = await r.json();
      if (!r.ok || !j.ok) {
        errEl.textContent = j.error || '密码错误';
        return;
      }
      token = j.token || '';
      if (token) localStorage.setItem('u60_token', token);
      document.getElementById('login-modal').classList.add('hidden');
      await pollStatus(true);
    } catch (e) {
      errEl.textContent = '网络连接异常';
    }
  };

  setInterval(() => pollStatus(false), 2000);
  setInterval(() => pollNeighborsOnce(), 1200);
  pollStatus(true);
})();

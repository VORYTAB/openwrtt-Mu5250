// SPDX-License-Identifier: GPL-3.0-or-later
// Shared "Remember Login State" persistence & rpcd session rehydration helper
// for OpenWrt LuCI (dispatcher.uc) and Mobile WebApp (/www/cgi-bin/u60-api).
// Stores ONLY SHA-256 session hashes + /etc/shadow password hash fingerprints (0600, zero plaintext).

import * as fs from 'fs';
import { sha256 } from 'digest';

const REMEMBER_MAX_AGE = 315360000; // 10 years (until manual logout or password change)

const STORE_DIR  = '/data/openwrt-custom/state';
const STORE_PATH = '/data/openwrt-custom/state/remember-sessions.json';
const MAX_REMEMBERED = 32;

function random_hex(nbytes) {
	let f = fs.open('/dev/urandom', 'r');
	if (!f) return sprintf('%08x%08x%08x%08x', time(), time() ^ 0x5a5a5a5a, 0x13572468, 0x24681357);
	let b = f.read(nbytes);
	f.close();
	let out = '';
	for (let i = 0; i < length(b); i++)
		out += sprintf('%02x', ord(b, i));
	return out;
}

function shadow_fingerprint(username) {
	let raw = fs.readfile('/etc/shadow') || '';
	let root_h = '';
	let user_h = '';
	for (let ln in split(raw, '\n')) {
		if (!ln) continue;
		let parts = split(ln, ':');
		if (length(parts) < 2) continue;
		if (parts[0] == 'root') root_h = parts[1];
		if (parts[0] == username) user_h = parts[1];
	}
	if (!root_h && !user_h) return '';
	return sha256(`${username}|${root_h}|${user_h || root_h}`);
}

function load_store() {
	let raw = fs.readfile(STORE_PATH);
	if (!raw) return { entries: {} };
	try {
		let d = json(raw);
		if (type(d) == 'object' && type(d.entries) == 'object')
			return d;
	} catch (e) {}
	return { entries: {} };
}

function save_store(store) {
	fs.mkdir(STORE_DIR, 0755);
	let pid = fs.readlink('/proc/self') || ('' + time());
	let tmp = `${STORE_PATH}.tmp.${pid}`;
	if (fs.writefile(tmp, sprintf('%J\n', store)) != null) {
		fs.chmod(tmp, 0600);
		fs.rename(tmp, STORE_PATH);
	}
}

function prune_store(store) {
	let entries = store.entries || {};
	let keys_arr = keys(entries);
	if (length(keys_arr) <= MAX_REMEMBERED)
		return;
	sort(keys_arr, (a, b) => ((entries[a]?.updated ?? 0) - (entries[b]?.updated ?? 0)));
	let drop_n = length(keys_arr) - MAX_REMEMBERED;
	for (let i = 0; i < drop_n; i++)
		delete entries[keys_arr[i]];
}

function grant_full_acls(ubus_conn, sid) {
	for (let f in fs.glob('/usr/share/rpcd/acl.d/*.json')) {
		let acl_doc;
		try {
			let fp = fs.open(f, 'r');
			if (!fp) continue;
			acl_doc = json(fp);
			fp.close();
		} catch (e) {
			continue;
		}
		if (type(acl_doc) != 'object') continue;

		for (let grp, def in acl_doc) {
			ubus_conn.call('session', 'grant', {
				ubus_rpc_session: sid,
				scope: 'access-group',
				objects: [ [ grp, 'read' ], [ grp, 'write' ] ]
			});
			for (let mode in [ 'read', 'write' ]) {
				let m = def?.[mode];
				if (type(m) != 'object') continue;

				if (type(m.ubus) == 'object') {
					let objs = [];
					for (let obj, funcs in m.ubus)
						if (type(funcs) == 'array')
							for (let fn in funcs) push(objs, [ obj, fn ]);
					if (length(objs))
						ubus_conn.call('session', 'grant', { ubus_rpc_session: sid, scope: 'ubus', objects: objs });
				}
				if (type(m.uci) == 'array') {
					let objs = [];
					for (let cfg in m.uci) push(objs, [ cfg, mode ]);
					if (length(objs))
						ubus_conn.call('session', 'grant', { ubus_rpc_session: sid, scope: 'uci', objects: objs });
				}
				if (type(m.file) == 'object') {
					let objs = [];
					for (let path, perms in m.file)
						if (type(perms) == 'array')
							for (let p in perms) push(objs, [ path, p ]);
					if (length(objs))
						ubus_conn.call('session', 'grant', { ubus_rpc_session: sid, scope: 'file', objects: objs });
				}
				if (type(m['cgi-io']) == 'array') {
					let objs = [];
					for (let cg in m['cgi-io']) push(objs, [ cg, mode ]);
					if (length(objs))
						ubus_conn.call('session', 'grant', { ubus_rpc_session: sid, scope: 'cgi-io', objects: objs });
				}
			}
		}
	}
}

function remember_register(username, sid, csrf_token) {
	if (!sid || !match(sid, /^[0-9a-f]{32}$/)) return false;
	let user = username || 'root';
	let fp = shadow_fingerprint(user);
	if (!fp) return false;

	let now = time();
	let store = load_store();
	store.entries[sha256(sid)] = {
		user,
		shadow_fp: fp,
		active_sid: sid,
		token: csrf_token || random_hex(16),
		created: now,
		updated: now
	};
	prune_store(store);
	save_store(store);
	return true;
}

function remember_restore(ubus_conn, raw_sid) {
	if (!ubus_conn || !raw_sid || !match(raw_sid, /^[0-9a-f]{32}$/))
		return null;

	let k = sha256(raw_sid);
	let store = load_store();
	let rec = store.entries?.[k];
	if (type(rec) != 'object' || !rec.user)
		return null;

	let cur_fp = shadow_fingerprint(rec.user);
	if (!cur_fp || cur_fp != rec.shadow_fp) {
		delete store.entries[k];
		save_store(store);
		return null;
	}

	if (rec.active_sid && match(rec.active_sid, /^[0-9a-f]{32}$/)) {
		let sdat = ubus_conn.call('session', 'get', { ubus_rpc_session: rec.active_sid });
		if (type(sdat?.values?.username) == 'string' && type(sdat?.values?.token) == 'string') {
			return {
				sid: rec.active_sid,
				user: rec.user,
				token: sdat.values.token,
				rotated: (rec.active_sid != raw_sid)
			};
		}
	}

	let created = ubus_conn.call('session', 'create', { timeout: 0 });
	let new_sid = created?.ubus_rpc_session;
	if (!new_sid || !match(new_sid, /^[0-9a-f]{32}$/))
		return null;

	let tok = rec.token || random_hex(16);
	grant_full_acls(ubus_conn, new_sid);
	ubus_conn.call('session', 'set', {
		ubus_rpc_session: new_sid,
		values: {
			username: rec.user,
			token: tok
		}
	});

	let now = time();
	rec.active_sid = new_sid;
	rec.token = tok;
	rec.updated = now;
	store.entries[k] = rec;
	store.entries[sha256(new_sid)] = {
		user: rec.user,
		shadow_fp: cur_fp,
		active_sid: new_sid,
		token: tok,
		created: rec.created || now,
		updated: now
	};
	prune_store(store);
	save_store(store);

	return {
		sid: new_sid,
		user: rec.user,
		token: tok,
		rotated: true
	};
}

function remember_revoke(ubus_conn, sids) {
	let list = (type(sids) == 'array') ? sids : [ sids ];
	let store = load_store();
	let dirty = false;
	let destroy_map = {};

	for (let s in list) {
		if (!s || !match(s, /^[0-9a-f]{32}$/)) continue;
		destroy_map[s] = true;
		let hk = sha256(s);
		let rec = store.entries?.[hk];
		if (rec) {
			if (rec.active_sid && match(rec.active_sid, /^[0-9a-f]{32}$/))
				destroy_map[rec.active_sid] = true;
			delete store.entries[hk];
			dirty = true;
		}
	}

	for (let ek, ev in { ...store.entries }) {
		if (ev?.active_sid && destroy_map[ev.active_sid]) {
			delete store.entries[ek];
			dirty = true;
		}
	}

	if (dirty)
		save_store(store);

	if (ubus_conn) {
		for (let dsid in keys(destroy_map))
			ubus_conn.call('session', 'destroy', { ubus_rpc_session: dsid });
	}
}

export { REMEMBER_MAX_AGE, remember_register, remember_restore, remember_revoke };

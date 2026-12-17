#!/usr/bin/env python3
"""End-to-end regression test for src/u60-smtp-send.c (SMTPS 465, STARTTLS 587, AUTH PLAIN/LOGIN, MIME UTF-8)."""

import base64
from email import message_from_bytes
from email.header import decode_header, make_header
import json
import os
from pathlib import Path
import socket
import ssl
import subprocess
import tempfile
import threading
import unittest


C_SRC = Path(__file__).resolve().parent.parent / "src" / "u60-smtp-send.c"


def _gen_self_signed_cert(td: Path):
    cert = td / "cert.pem"
    key = td / "key.pem"
    subprocess.run(
        [
            "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
            "-keyout", str(key), "-out", str(cert), "-days", "1",
            "-subj", "/CN=localhost",
            "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1",
        ],
        check=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    return cert, key


class MockSmtpServer:
    def __init__(self, cert: Path, key: Path, mode="ssl", auth_mech="PLAIN LOGIN", expect_user="bot@qq.com", expect_pass="secret123"):
        self.mode = mode
        self.auth_mech = auth_mech
        self.expect_user = expect_user
        self.expect_pass = expect_pass
        self.ssl_ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        self.ssl_ctx.load_cert_chain(certfile=str(cert), keyfile=str(key))
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.sock.bind(("127.0.0.1", 0))
        self.sock.listen(4)
        self.port = self.sock.getsockname()[1]
        self.received = []
        self._stop = False
        self.thread = threading.Thread(target=self._accept_loop, daemon=True)
        self.thread.start()

    def close(self):
        self._stop = True
        try:
            self.sock.close()
        except OSError:
            pass

    def _accept_loop(self):
        while not self._stop:
            try:
                conn, _ = self.sock.accept()
            except OSError:
                break
            threading.Thread(target=self._handle_client, args=(conn,), daemon=True).start()

    def _handle_client(self, raw_conn: socket.socket):
        conn = raw_conn
        try:
            if self.mode == "ssl":
                conn = self.ssl_ctx.wrap_socket(conn, server_side=True)
            f = conn.makefile("rwb", buffering=0)
            f.write(b"220 localhost ESMTP ready\r\n")
            authed = False
            tls_active = (self.mode == "ssl")
            mail_from = ""
            rcpts = []
            while True:
                line = self._readline(f)
                if not line:
                    break
                upper = line.upper()
                if upper.startswith(b"EHLO "):
                    if self.mode == "starttls" and not tls_active:
                        f.write(b"250-localhost\r\n250 STARTTLS\r\n")
                    else:
                        f.write(f"250-localhost\r\n250 AUTH {self.auth_mech}\r\n".encode())
                elif upper == b"STARTTLS" and self.mode == "starttls" and not tls_active:
                    f.write(b"220 Ready to start TLS\r\n")
                    conn = self.ssl_ctx.wrap_socket(conn, server_side=True)
                    f = conn.makefile("rwb", buffering=0)
                    tls_active = True
                elif upper.startswith(b"AUTH PLAIN "):
                    if "PLAIN" not in self.auth_mech:
                        f.write(b"504 Unrecognized authentication type\r\n")
                        continue
                    b64 = line.split(b" ", 2)[2].strip()
                    parts = base64.b64decode(b64).split(b"\x00")
                    user = parts[1].decode()
                    pw = parts[2].decode()
                    if user == self.expect_user and pw == self.expect_pass:
                        authed = True
                        f.write(b"235 Authentication successful\r\n")
                    else:
                        f.write(b"535 Error: authentication failed\r\n")
                        break
                elif upper == b"AUTH LOGIN":
                    f.write(b"334 VXNlcm5hbWU6\r\n")
                    u_line = self._readline(f)
                    f.write(b"334 UGFzc3dvcmQ6\r\n")
                    p_line = self._readline(f)
                    user = base64.b64decode(u_line.strip()).decode()
                    pw = base64.b64decode(p_line.strip()).decode()
                    if user == self.expect_user and pw == self.expect_pass:
                        authed = True
                        f.write(b"235 Authentication successful\r\n")
                    else:
                        f.write(b"535 Error: authentication failed\r\n")
                        break
                elif upper.startswith(b"MAIL FROM:"):
                    if not authed:
                        f.write(b"530 Authentication required\r\n")
                        continue
                    mail_from = line.decode().split(":", 1)[1].strip()
                    f.write(b"250 OK\r\n")
                elif upper.startswith(b"RCPT TO:"):
                    rcpts.append(line.decode().split(":", 1)[1].strip())
                    f.write(b"250 OK\r\n")
                elif upper == b"DATA":
                    f.write(b"354 End data with <CR><LF>.<CR><LF>\r\n")
                    data_buf = bytearray()
                    while True:
                        dl = self._readline_raw(f)
                        if not dl or dl in (b".\r\n", b".\n"):
                            break
                        data_buf.extend(dl)
                    self.received.append({
                        "tls": tls_active,
                        "mail_from": mail_from,
                        "rcpts": rcpts,
                        "raw": bytes(data_buf),
                    })
                    f.write(b"250 Queued\r\n")
                elif upper == b"QUIT":
                    f.write(b"221 Bye\r\n")
                    break
                else:
                    f.write(b"500 Unknown\r\n")
        finally:
            try:
                conn.close()
            except OSError:
                pass

    @staticmethod
    def _readline_raw(f):
        buf = bytearray()
        while True:
            ch = f.read(1)
            if not ch:
                return bytes(buf)
            buf.extend(ch)
            if ch == b"\n":
                return bytes(buf)

    @classmethod
    def _readline(cls, f):
        return cls._readline_raw(f).rstrip(b"\r\n")


class SmtpSendTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.td_obj = tempfile.TemporaryDirectory()
        cls.td = Path(cls.td_obj.name)
        cls.bin = cls.td / "u60-smtp-send"
        cc = os.environ.get("CC", "cc")
        subprocess.run(
            [cc, "-std=c11", "-O2", "-Wall", "-Wextra", "-Werror", str(C_SRC), "-ldl", "-o", str(cls.bin)],
            check=True,
        )
        cls.cert, cls.key = _gen_self_signed_cert(cls.td)

    @classmethod
    def tearDownClass(cls):
        cls.td_obj.cleanup()

    def _run_send(self, payload: dict):
        proc = subprocess.run(
            [str(self.bin)],
            input=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=15,
        )
        return proc.returncode, json.loads(proc.stdout.decode("utf-8"))

    def test_smtps_465_utf8_and_multi_recipients(self):
        srv = MockSmtpServer(self.cert, self.key, mode="ssl", auth_mech="PLAIN LOGIN")
        try:
            rc, out = self._run_send({
                "host": "localhost",
                "port": srv.port,
                "security": "ssl",
                "user": "bot@qq.com",
                "pass": "secret123",
                "from_name": "U60 Pro 短信网关",
                "to": "a@example.com, b@example.org",
                "subject": "🔑 验证码 849206 · 10086",
                "body": "【中国移动】您的验证码是 849206，5 分钟内有效。\n第二行测试。",
                "ca_file": str(self.cert),
            })
            self.assertEqual(rc, 0, out)
            self.assertTrue(out["ok"])
            self.assertEqual(len(srv.received), 1)
            rec = srv.received[0]
            self.assertTrue(rec["tls"])
            self.assertEqual(rec["mail_from"], "<bot@qq.com>")
            self.assertEqual(rec["rcpts"], ["<a@example.com>", "<b@example.org>"])
            msg = message_from_bytes(rec["raw"])
            subj = str(make_header(decode_header(msg["Subject"])))
            self.assertEqual(subj, "🔑 验证码 849206 · 10086")
            body = msg.get_payload(decode=True).decode("utf-8")
            self.assertIn("849206", body)
            self.assertIn("第二行测试", body)
        finally:
            srv.close()

    def test_starttls_587_auth_login_fallback_and_bad_password(self):
        srv = MockSmtpServer(self.cert, self.key, mode="starttls", auth_mech="LOGIN")
        try:
            rc, out = self._run_send({
                "host": "localhost",
                "port": srv.port,
                "security": "starttls",
                "user": "bot@qq.com",
                "pass": "secret123",
                "to": ["dest@example.com"],
                "subject": "📵 未接来电 · 13800138000",
                "body": "来自 13800138000 的未接来电。",
                "ca_file": str(self.cert),
            })
            self.assertEqual(rc, 0, out)
            self.assertTrue(out["ok"])
            self.assertEqual(len(srv.received), 1)
            self.assertTrue(srv.received[0]["tls"])

            rc_bad, out_bad = self._run_send({
                "host": "localhost",
                "port": srv.port,
                "security": "starttls",
                "user": "bot@qq.com",
                "pass": "wrong-pass",
                "to": "dest@example.com",
                "subject": "test",
                "body": "test",
                "ca_file": str(self.cert),
            })
            self.assertNotEqual(rc_bad, 0)
            self.assertFalse(out_bad["ok"])
            self.assertEqual(out_bad["code"], 535)
        finally:
            srv.close()


if __name__ == "__main__":
    unittest.main()

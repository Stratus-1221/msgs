#!/usr/bin/env python3
"""Msgs server: puts a small, login-protected web API in front of gmcli.

It reads gmcli's local database directly (read-only) and runs gmcli itself for
anything that touches the phone. Python 3.9+, standard library only.

  python3 server.py --set-password     do this once
  python3 server.py                    then open http://127.0.0.1:8787
"""
import argparse, getpass, hashlib, hmac, json, mimetypes, os, re, secrets, shutil
import signal, sqlite3, subprocess, sys, threading, time
from collections import OrderedDict
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse

HOME = Path.home()
WEB = Path(__file__).resolve().parent.parent
WEB_FILES = {"index.html", "app.js", "demo.js", "style.css", "figtree.woff2"}
CONFIG = Path(os.environ.get("XDG_CONFIG_HOME") or HOME / ".config") / "msgs"
SESSION_DAYS = 30
MAX_BODY = 64 * 1024
MAX_TEXT = 5000
KNOWN_SCHEMA = 4


def store_dir():
    if os.environ.get("GMCLI_STORE"):
        return Path(os.environ["GMCLI_STORE"])
    return Path(os.environ.get("XDG_STATE_HOME") or HOME / ".local" / "state") / "gmcli"


# ---------------------------------------------------------------- site data

class Site:
    """Password, logins, and what you've read here. Kept apart from gmcli's data."""

    def __init__(self):
        CONFIG.mkdir(parents=True, exist_ok=True)
        os.chmod(CONFIG, 0o700)
        path = CONFIG / "site.db"
        self.lock = threading.Lock()
        self.db = sqlite3.connect(path, check_same_thread=False)
        os.chmod(path, 0o600)
        with self.lock, self.db:
            self.db.execute("CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT)")
            self.db.execute("CREATE TABLE IF NOT EXISTS logins(token TEXT PRIMARY KEY, expires REAL)")
            self.db.execute("CREATE TABLE IF NOT EXISTS seen(chat TEXT PRIMARY KEY, ts INTEGER)")

    @staticmethod
    def _hash(password, salt):
        return hashlib.scrypt(password.encode(), salt=salt, n=2**14, r=8, p=1).hex()

    def set_password(self, password):
        salt = secrets.token_bytes(16)
        with self.lock, self.db:
            self.db.execute("REPLACE INTO kv VALUES('password', ?)",
                            (salt.hex() + ":" + self._hash(password, salt),))
            self.db.execute("DELETE FROM logins")  # signs out every device

    def has_password(self):
        with self.lock:
            return self.db.execute("SELECT 1 FROM kv WHERE k='password'").fetchone() is not None

    def check_password(self, password):
        with self.lock:
            row = self.db.execute("SELECT v FROM kv WHERE k='password'").fetchone()
        if not row:
            return False
        salt, want = row[0].split(":")
        return hmac.compare_digest(self._hash(password, bytes.fromhex(salt)), want)

    def login(self):
        token = secrets.token_urlsafe(32)
        now = time.time()
        with self.lock, self.db:
            self.db.execute("DELETE FROM logins WHERE expires < ?", (now,))
            self.db.execute("INSERT INTO logins VALUES(?, ?)",
                            (hashlib.sha256(token.encode()).hexdigest(), now + SESSION_DAYS * 86400))
        return token

    def valid(self, token):
        digest = hashlib.sha256(token.encode()).hexdigest()
        with self.lock:
            return self.db.execute("SELECT 1 FROM logins WHERE token=? AND expires>?",
                                   (digest, time.time())).fetchone() is not None

    def logout(self, token):
        with self.lock, self.db:
            self.db.execute("DELETE FROM logins WHERE token=?",
                            (hashlib.sha256(token.encode()).hexdigest(),))

    def mark_seen(self, chat, ts):
        with self.lock, self.db:
            self.db.execute("INSERT INTO seen VALUES(?,?) ON CONFLICT(chat) "
                            "DO UPDATE SET ts=max(ts, excluded.ts)", (chat, ts))

    def seen(self):
        with self.lock:
            return dict(self.db.execute("SELECT chat, ts FROM seen"))


# ----------------------------------------------------------- gmcli archive

class Archive:
    """Read-only view of gmcli.db."""

    MSG = ("m.message_id, m.conversation_id, m.sender_id, m.body, m.timestamp_ms, m.status, "
           "m.is_from_me, m.media_id, m.mime_type, m.reactions_json, m.reply_to_id")

    def __init__(self, path):
        self.path = path

    def connect(self):
        if not self.path.exists():
            raise ApiError(503, "no_archive", "gmcli hasn't synced anything yet.")
        db = sqlite3.connect(self.path.as_uri() + "?mode=ro", uri=True, timeout=5)
        db.row_factory = sqlite3.Row
        return db

    def query(self, sql, args=()):
        db = self.connect()
        try:
            return db.execute(sql, args).fetchall()
        except sqlite3.OperationalError as e:
            raise ApiError(503, "archive_error", f"Couldn't read gmcli's database: {e}")
        finally:
            db.close()

    def schema(self):
        return self.query("SELECT max(version) v FROM schema_version")[0]["v"]

    def names(self):
        """participant id -> display name, preferring gmcli aliases."""
        rows = self.query("SELECT c.participant_id id, c.name, c.formatted_number num, c.e164, a.alias "
                          "FROM contacts c LEFT JOIN aliases a "
                          "ON a.target_type='contact' AND a.target_id=c.participant_id")
        return {r["id"]: r["alias"] or r["name"] or r["num"] or r["e164"] for r in rows}

    @staticmethod
    def people(row, names):
        out = []
        for p in json.loads(row["participants_json"] or "[]"):
            number = p.get("formatted_number") or p.get("e164") or ""
            out.append({"id": p.get("id", ""), "me": bool(p.get("is_me")), "number": number,
                        "name": names.get(p.get("id")) or p.get("name") or number or "Unknown"})
        return out

    def chats(self, seen):
        rows = self.query(
            "SELECT c.*, a.alias FROM conversations c LEFT JOIN aliases a "
            "ON a.target_type='conversation' AND a.target_id=c.conversation_id "
            "ORDER BY c.last_message_ts DESC LIMIT 1000")
        last = {r["conversation_id"]: r for r in self.query(
            f"SELECT {self.MSG}, max(m.timestamp_ms) FROM messages m "
            "WHERE m.status NOT IN (3) GROUP BY m.conversation_id")}
        names, out = self.names(), []
        for r in rows:
            people = self.people(r, names)
            others = [p for p in people if not p["me"]]
            title = r["alias"] or r["name"] or ", ".join(p["name"] for p in others) or "Unknown"
            m = last.get(r["conversation_id"])
            ts = max(r["last_message_ts"], m["timestamp_ms"] if m else 0)
            if not ts and not m:
                continue
            unread = bool(r["unread"]) and ts > seen.get(r["conversation_id"], 0)
            out.append({"id": r["conversation_id"], "name": title, "group": bool(r["is_group"]),
                        "people": people, "ts": ts, "pinned": bool(r["pinned"]), "unread": unread,
                        "last": self.message(m) if m else None})
        out.sort(key=lambda c: (not c["pinned"], -c["ts"]))
        return out

    @staticmethod
    def message(r):
        reactions = []
        if r["reactions_json"]:
            reactions = [{"emoji": x.get("emoji", ""), "by": x.get("participants") or []}
                         for x in json.loads(r["reactions_json"])]
        return {"id": r["message_id"], "chat": r["conversation_id"], "from": r["sender_id"],
                "text": r["body"] or "", "ts": r["timestamp_ms"], "status": r["status"],
                "mine": bool(r["is_from_me"]), "media": bool(r["media_id"]),
                "mime": r["mime_type"] or "", "reactions": reactions, "replyTo": r["reply_to_id"]}

    def messages(self, chat, before=None, around=None, limit=60):
        base = f"SELECT {self.MSG} FROM messages m WHERE m.conversation_id=? AND m.status<>3 "
        if around:
            hit = self.query("SELECT timestamp_ms t FROM messages WHERE message_id=? AND conversation_id=?",
                             (around, chat))
            if not hit:
                raise ApiError(404, "not_found", "That message isn't in the archive.")
            # everything from a bit before the hit up to now, so the thread stays continuous
            start = self.query("SELECT min(t) t FROM (SELECT timestamp_ms t FROM messages WHERE "
                               "conversation_id=? AND timestamp_ms<=? ORDER BY timestamp_ms DESC LIMIT 30)",
                               (chat, hit[0]["t"]))[0]["t"]
            rows = self.query(base + "AND m.timestamp_ms>=? ORDER BY m.timestamp_ms, m.message_id", (chat, start))
            more = bool(self.query("SELECT 1 FROM messages WHERE conversation_id=? AND timestamp_ms<? LIMIT 1",
                                   (chat, start)))
        else:
            cond, args = "", [chat]
            if before:
                ts, _, mid = before.partition(":")
                cond, args = "AND (m.timestamp_ms, m.message_id) < (?, ?) ", [chat, int(ts), mid]
            rows = self.query(base + cond + "ORDER BY m.timestamp_ms DESC, m.message_id DESC LIMIT ?",
                              (*args, limit + 1))
            more = len(rows) > limit
            rows = rows[:limit][::-1]
        msgs = [self.message(r) for r in rows]
        have = {m["id"] for m in msgs}
        want = [m["replyTo"] for m in msgs if m["replyTo"] and m["replyTo"] not in have]
        quoted = {}
        for i in range(0, len(want), 500):
            part = want[i:i + 500]
            for r in self.query(f"SELECT {self.MSG} FROM messages m WHERE m.message_id IN "
                                f"({','.join('?' * len(part))})", part):
                quoted[r["message_id"]] = self.message(r)
        return {"messages": msgs, "more": more, "quoted": quoted}

    def search(self, q):
        if len(q) >= 3:  # the index is built from three-letter chunks
            rows = self.query(
                f"SELECT {self.MSG} FROM messages_fts f JOIN messages m ON m.message_id=f.message_id "
                "WHERE messages_fts MATCH ? AND m.status<>3 ORDER BY m.timestamp_ms DESC LIMIT 60",
                ('"' + q.replace('"', '""') + '"',))
        else:
            like = "%" + re.sub(r"([\\%_])", r"\\\1", q) + "%"
            rows = self.query(f"SELECT {self.MSG} FROM messages m WHERE m.body LIKE ? ESCAPE '\\' "
                              "AND m.status<>3 ORDER BY m.timestamp_ms DESC LIMIT 60", (like,))
        return [self.message(r) for r in rows]

    def one(self, mid):
        rows = self.query(f"SELECT {self.MSG} FROM messages m WHERE m.message_id=?", (mid,))
        if not rows:
            raise ApiError(404, "not_found", "That message isn't in the archive.")
        return self.message(rows[0])

    def require_chat(self, chat):
        if not self.query("SELECT 1 FROM conversations WHERE conversation_id=?", (chat,)):
            raise ApiError(404, "not_found", "That chat isn't in the archive.")

    def health(self):
        try:
            rows = self.query("SELECT phone, invalidation FROM connection_health WHERE id=1")
            return dict(rows[0]) if rows else {}
        except ApiError:
            return {}


# ------------------------------------------------------------------- phone

class Phone:
    """Runs gmcli. Live sync and one-off commands share a single login file, so
    they take turns: sync is stopped, the command runs, sync starts again."""

    # Errors that can only happen before a text reaches the phone. Anything else
    # is reported as "not sure", because retrying could send it twice.
    NOT_SENT = ("send rejected by phone", "connect:", "wait for google messages",
                "set active google messages", "not paired", "no paired", "no session",
                "open session", "load session", "read-only", "usage")

    def __init__(self, binary, archive):
        self.bin, self.archive = binary, archive
        self.cv = threading.Condition()
        self.turn = threading.Lock()
        self.pending, self.proc, self.stopping = 0, None, False
        self.state, self.detail, self.first = "starting", "", True

    def argv(self, *args, write=False):
        return [self.bin, "--json", "--log-level", "warn"] + (["--read-only=false"] if write else []) + list(args)

    def follow(self):
        delay = 2
        while True:
            with self.cv:
                self.cv.wait_for(lambda: self.stopping or not self.pending)
                if self.stopping:
                    return
                size = ("100", "20") if self.first else ("15", "5")
                try:
                    self.proc = subprocess.Popen(
                        self.argv("sync", "--follow", "--conversations", size[0], "--recent", size[1]),
                        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                        stderr=subprocess.PIPE, text=True, errors="replace")
                except OSError as e:
                    self.state, self.detail, self.stopping = "no_gmcli", str(e), True
                    return
                proc, self.state, started = self.proc, "ok", time.time()
            tail = ""
            for line in proc.stderr:
                tail = line.strip() or tail
            code = proc.wait()
            with self.cv:
                self.proc = None
                self.cv.notify_all()
                if self.stopping:
                    return
                if time.time() - started > 60:
                    self.first, delay = False, 2
                if self.pending:
                    continue  # we stopped it on purpose
                self.detail = tail[-300:]
                print("gmcli sync stopped:", code, self.detail, file=sys.stderr)
                if code == 3 or not (store_dir() / "session.json").exists():
                    self.state = "needs_auth"
                    before = self._session_mtime()
                    while not self.stopping and self._session_mtime() == before:
                        self.cv.wait(3)
                    delay = 2
                else:
                    self.state = "reconnecting"
                    self.cv.wait(delay)
                    delay = min(delay * 2, 300)

    @staticmethod
    def _session_mtime():
        try:
            return (store_dir() / "session.json").stat().st_mtime
        except OSError:
            return None

    def _halt(self):
        proc = self.proc
        if proc and proc.poll() is None:
            proc.send_signal(signal.SIGINT)
            try:
                proc.wait(10)
            except subprocess.TimeoutExpired:
                proc.kill()

    def run(self, *args, write=False, timeout=100):
        if self.state in ("needs_auth", "no_gmcli"):
            raise ApiError(503, "offline", "Not connected to your phone. Nothing was sent.")
        with self.cv:
            self.pending += 1
        try:
            with self.turn:
                self._halt()
                with self.cv:
                    self.cv.wait_for(lambda: self.proc is None, 15)
                try:
                    r = subprocess.run(self.argv(*args, write=write), stdin=subprocess.DEVNULL,
                                       capture_output=True, text=True, errors="replace", timeout=timeout)
                except subprocess.TimeoutExpired:
                    raise ApiError(504, "unsure", "Your phone didn't answer in time.")
                if r.returncode:
                    err = (r.stderr.strip() or r.stdout.strip() or "gmcli failed").splitlines()[-1][-300:]
                    print("gmcli", args[0], args[1], "failed:", err, file=sys.stderr)
                    low = err.lower()
                    sure = any(s in low for s in self.NOT_SENT) and "libgm send" not in low and "echo" not in low
                    raise ApiError(502, "failed" if sure else "unsure", err)
                try:
                    return json.loads(r.stdout or "{}")
                except ValueError:
                    return {}
        finally:
            with self.cv:
                self.pending -= 1
                self.cv.notify_all()

    def status(self):
        state = self.state
        if state == "ok":
            h = self.archive.health()
            if h.get("phone") == "unresponsive":
                state = "phone_offline"
        return {"state": state}

    def stop(self):
        with self.cv:
            self.stopping = True
            self.cv.notify_all()
        self._halt()


class Changes:
    """Lets the page wait for news without polling every second."""

    def __init__(self, archive, phone):
        self.cv, self.version = threading.Condition(), 1
        self.archive, self.phone = archive, phone

    def bump(self):
        with self.cv:
            self.version += 1
            self.cv.notify_all()

    def watch(self):
        db, seen = None, None
        while True:
            try:
                db = db or self.archive.connect()
                now = (db.execute("PRAGMA data_version").fetchone()[0], self.phone.state)
            except (ApiError, sqlite3.Error):
                db, now = None, (None, self.phone.state)
            if now != seen:
                seen = now
                self.bump()
            time.sleep(0.7)

    def wait(self, since, timeout=25):
        with self.cv:
            self.cv.wait_for(lambda: self.version != since, timeout)
            return self.version


# -------------------------------------------------------------------- http

class ApiError(Exception):
    def __init__(self, http, code, message):
        super().__init__(message)
        self.http, self.code, self.message = http, code, message


class Throttle:
    """After 5 wrong passwords, logins pause for 30 seconds, then longer."""

    def __init__(self):
        self.lock, self.fails, self.until = threading.Lock(), 0, 0

    def check(self):
        with self.lock:
            left = self.until - time.time()
        if left > 0:
            raise ApiError(429, "slow_down", f"Too many tries. Wait {int(left) + 1} seconds.")

    def result(self, ok):
        with self.lock:
            self.fails = 0 if ok else self.fails + 1
            if self.fails >= 5:
                self.until = time.time() + min(30 * 2 ** (self.fails - 5), 3600)


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version, sys_version = "msgs", ""
    timeout = 60
    app = None

    def log_message(self, *a):
        pass  # request paths contain chat ids and searches

    def do_GET(self): self.handle_any("GET")
    def do_POST(self): self.handle_any("POST")

    def do_OPTIONS(self):
        self.send_response(204)
        self.cors()
        self.send_header("Content-Length", "0")
        self.end_headers()

    def cors(self):
        origin = self.headers.get("Origin")
        self.send_header("Vary", "Origin")
        if origin and origin in self.app.origins:
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Access-Control-Allow-Headers", "Authorization, Content-Type")
            self.send_header("Access-Control-Allow-Methods", "GET, POST")
            self.send_header("Access-Control-Allow-Private-Network", "true")
            self.send_header("Access-Control-Max-Age", "600")

    def reply(self, status, body, ctype="application/json", extra=()):
        if isinstance(body, Raw):
            body, ctype = body.data, "application/octet-stream"
            extra = [("Cache-Control", "private, max-age=86400")]
        elif not isinstance(body, bytes):
            body = json.dumps(body, ensure_ascii=False).encode("utf-8", "replace")
        self.send_response(status)
        self.cors()
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "no-referrer")
        for k, v in extra or [("Cache-Control", "no-store")]:
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def handle_any(self, method):
        try:
            self.route(method)
        except (ConnectionError, TimeoutError):  # the browser went away
            self.close_connection = True

    def route(self, method):
        try:
            url = urlparse(self.path)
            parts = [unquote(p) for p in url.path.strip("/").split("/")]
            body = self.read_body() if method == "POST" else {}
            if parts[0] != "api":
                return self.static(method, url.path)
            self.reply(200, self.api(method, parts[1:], parse_qs(url.query), body))
        except ApiError as e:
            self.reply(e.http, {"error": e.code, "message": e.message})
        except (ConnectionError, TimeoutError):
            raise
        except Exception as e:
            print("error:", type(e).__name__, e, file=sys.stderr)
            self.reply(500, {"error": "server", "message": "The server hit a bug. Check its log."})

    def read_body(self):
        try:
            size = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            size = -1
        if not 0 <= size <= MAX_BODY:
            self.close_connection = True
            raise ApiError(413, "too_big", "That request is too big.")
        raw = self.rfile.read(size)
        try:
            data = json.loads(raw or b"{}")
        except ValueError:
            data = None
        if not isinstance(data, dict):
            raise ApiError(400, "bad_request", "Expected JSON.")
        return data

    def static(self, method, path):
        name = path.lstrip("/") or "index.html"
        if method != "GET" or name not in WEB_FILES:
            raise ApiError(404, "not_found", "Not found.")
        ctype = mimetypes.guess_type(name)[0] or "font/woff2"
        self.reply(200, (WEB / name).read_bytes(), ctype, [("Cache-Control", "no-cache")])

    def api(self, method, p, q, body):
        app = self.app
        route = (method, *p)
        if route == ("POST", "login"):
            app.throttle.check()
            ok = app.site.check_password(str(body.get("password", "")))
            app.throttle.result(ok)
            if not ok:
                raise ApiError(401, "wrong_password", "Wrong password.")
            return {"token": app.site.login()}

        auth = self.headers.get("Authorization", "")
        token = auth[7:] if auth.startswith("Bearer ") else ""
        if not token or not app.site.valid(token):
            raise ApiError(401, "signed_out", "Sign in again.")

        first = lambda k, d=None: (q.get(k) or [d])[0]
        if route == ("POST", "logout"):
            app.site.logout(token)
            return {}
        if route == ("GET", "changes"):
            since = first("since", "0")
            return {"version": app.changes.wait(int(since) if since.isdigit() else 0), **app.phone.status()}
        if route == ("GET", "chats"):
            return {"chats": app.archive.chats(app.site.seen())}
        if route == ("GET", "search"):
            text = first("q", "").strip()[:200]
            return {"messages": app.archive.search(text) if text else []}
        if len(p) == 3 and p[0] == "chats":
            chat = p[1]
            app.archive.require_chat(chat)
            if method == "GET" and p[2] == "messages":
                before = first("before")
                if before and not re.match(r"\d+:", before):
                    raise ApiError(400, "bad_request", "Bad position.")
                return app.archive.messages(chat, before, first("around"))
            if method == "POST" and p[2] == "read":
                app.site.mark_seen(chat, int(body.get("ts") or 0))
                app.changes.bump()
                return {}
            if method == "POST" and p[2] == "older":
                app.phone.run("history", "backfill", "--chat=" + chat, "--requests", "2", "--count", "50",
                              timeout=180)
                return {}
            if method == "POST" and p[2] == "send":
                return app.send(chat, body)
        if len(p) == 3 and route[0] == "POST" and p[0] == "messages" and p[2] == "react":
            emoji = str(body.get("emoji", ""))
            if not emoji or len(emoji) > 16:
                raise ApiError(400, "bad_request", "Pick an emoji.")
            app.archive.one(p[1])
            action = {"remove": ["--remove"], "switch": ["--switch"]}.get(body.get("action"), [])
            app.phone.run("send", "react", "--message=" + p[1], "--emoji=" + emoji, *action, write=True)
            return {}
        if route[0] == "GET" and len(p) == 2 and p[0] == "media":
            return self.media(p[1])
        raise ApiError(404, "not_found", "Not found.")

    def media(self, mid):
        app = self.app
        m = app.archive.one(mid)
        if not m["media"]:
            raise ApiError(404, "not_found", "That message has no attachment.")
        cache = store_dir() / "media"
        cache.mkdir(parents=True, exist_ok=True)
        path = cache / ("msgs-" + hashlib.sha256(mid.encode()).hexdigest()[:32])
        if not path.exists():
            part = path.with_name(path.name + ".part")
            app.phone.run("media", "download", "--message=" + mid, "--out=" + str(part))
            part.replace(path)
        return Raw(path.read_bytes())


class Raw:
    """Attachment bytes. Always sent as a plain download, never as a page."""

    def __init__(self, data):
        self.data = data


class App:
    def __init__(self, args):
        self.site = Site()
        self.archive = Archive(store_dir() / "gmcli.db")
        self.phone = Phone(args.gmcli, self.archive)
        self.changes = Changes(self.archive, self.phone)
        self.throttle = Throttle()
        self.origins = {o.rstrip("/") for o in args.origin}
        self.sent, self.sent_lock = OrderedDict(), threading.Lock()

    def send(self, chat, body):
        text = body.get("text")
        key = str(body.get("key") or "")
        if not isinstance(text, str) or not text.strip() or len(text) > MAX_TEXT or "\0" in text:
            raise ApiError(400, "bad_request", f"Messages can be 1 to {MAX_TEXT} characters.")
        if not key:
            raise ApiError(400, "bad_request", "Missing key.")
        with self.sent_lock:  # the same send arriving twice only goes out once
            if key in self.sent:
                raise ApiError(409, "duplicate", "Already sending that one.")
            self.sent[key] = True
            while len(self.sent) > 500:
                self.sent.popitem(last=False)
        args = ["send", "text", "--to=" + chat, "--message=" + text]
        if body.get("replyTo"):
            args.append("--reply-to=" + str(body["replyTo"]))
        return {"id": self.phone.run(*args, write=True).get("message_id")}


def main():
    ap = argparse.ArgumentParser(description="Web server for Msgs")
    ap.add_argument("--set-password", action="store_true", help="choose the site password and sign out all devices")
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8787)
    ap.add_argument("--origin", action="append", default=[], metavar="URL",
                    help="another site allowed to use this server, e.g. https://msgs.example.dev")
    ap.add_argument("--gmcli", default=shutil.which("gmcli") or str(HOME / ".local/bin/gmcli"))
    args = ap.parse_args()
    app = App(args)

    if args.set_password:
        pw = getpass.getpass("New password (12+ characters): ")
        if len(pw) < 12:
            sys.exit("Too short. Anyone who guesses it can read and send your texts.")
        if pw != getpass.getpass("Again: "):
            sys.exit("Those didn't match.")
        app.site.set_password(pw)
        print("Saved. Every device is signed out.")
        return
    if not app.site.has_password():
        sys.exit("Set a password first: python3 server.py --set-password")
    if app.archive.path.exists() and app.archive.schema() != KNOWN_SCHEMA:
        print(f"Heads up: gmcli's database is version {app.archive.schema()}, this was written for "
              f"{KNOWN_SCHEMA}. Things may break.", file=sys.stderr)

    Handler.app = app
    httpd = ThreadingHTTPServer((args.host, args.port), Handler)
    httpd.daemon_threads = True
    sync = threading.Thread(target=app.phone.follow)
    sync.start()
    threading.Thread(target=app.changes.watch, daemon=True).start()

    def quit_(*_):
        threading.Thread(target=httpd.shutdown).start()
    signal.signal(signal.SIGTERM, quit_)
    signal.signal(signal.SIGINT, quit_)
    print(f"Msgs is on http://{args.host}:{args.port}")
    httpd.serve_forever()
    app.phone.stop()
    sync.join(12)


if __name__ == "__main__":
    main()

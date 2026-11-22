import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, stat, writeFile, rm, symlink } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import crypto from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import { createWebServer } from "../dist/http/server.js";
import { createHub } from "../dist/ws/hub.js";
import { ApiTokenStore } from "../dist/http/apiToken.js";
import { runCli } from "../dist/cli.js";
import { LoginController } from "../dist/line/login.js";
import { ChatStore } from "../dist/model/store.js";
import { MediaService } from "../dist/media/service.js";

export const CHAT = `c${"a".repeat(32)}`;

class FakeProvider {
  restoreResult = true;
  channels = [{ channelId: "c1", kind: "group", name: "測試群組" }, { channelId: CHAT, kind: "group", name: "真實格式群組" }];
  history = { messages: [], hasMore: false };
  historyError = undefined;
  calls = [];
  sendError = undefined;
  async restoreSession() { return this.restoreResult; }
  loginQR(callbacks) { this.callbacks = callbacks; return new Promise((resolve) => { this.finish = resolve; }); }
  getProfile() { return { userId: "u-me", displayName: "測試帳號" }; }
  async fetchChannels() { return this.channels; }
  logoutResult = { remoteRevoked: true };
  logoutError = undefined;
  async logout() { if (this.logoutError) throw this.logoutError; return this.logoutResult; }
  async close() {}
  watchedJoins = [];
  watchSquareJoins(chatIds) { this.watchedJoins = [...chatIds]; }
  async fetchSticker(id) {
    if (id === "404") return undefined;
    if (id === "500") throw new Error("upstream down");
    return { mime: "image/png", bytes: Buffer.from(`png-${id}`) };
  }
  async fetchAvatar(host, hash, full) {
    if (hash === "missing00") return undefined;
    return { mime: "image/jpeg", bytes: Buffer.from(`jpeg-${host}-${hash}${full ? "-full" : ""}`) };
  }
  async fetchMessageMedia(id) {
    if (id === "404") return undefined;
    return { mime: "video/mp4", bytes: Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom"), Buffer.from(`-${id}-0123456789`)]) };
  }
  fileFetches = 0;
  async fetchMessageFile(id) {
    this.fileFetches += 1;
    return { mime: "application/octet-stream", bytes: Buffer.from("<script>alert(1)</script>"), filename: `報告 (${id})'s.html` };
  }
  stickerPackages = [];
  stickersError = undefined;
  async fetchStickerPackages() {
    this.calls.push(["stickers"]);
    if (this.stickersError) throw this.stickersError;
    return this.stickerPackages;
  }
  async fetchStickerPack(id) {
    if (id === "404") return undefined;
    return { mime: "image/png", bytes: Buffer.from(`icon-${id}`) };
  }
  markError = undefined;
  async markRead(channel, messageId) {
    this.calls.push(["read", channel, messageId]);
    if (this.markError) throw this.markError;
  }
  readPositions = [];
  readError = undefined;
  async fetchReadPositions(channel) {
    this.calls.push(["read-range", channel]);
    if (this.readError) throw this.readError;
    return this.readPositions;
  }
  async fetchHistory(channel, limit, before) {
    this.calls.push(["history", channel, limit, before]);
    if (this.historyError) throw this.historyError;
    return this.history;
  }
  admins = [];
  ownMemberId = `p${"f".repeat(32)}`;
  adminsError = undefined;
  async fetchChatAdmins(channel) {
    this.calls.push(["admins", channel]);
    if (this.adminsError) throw this.adminsError;
    return { ownMemberId: this.ownMemberId, admins: this.admins };
  }
  noteError = undefined;
  async fetchNoteText(channel, messageId) {
    this.calls.push(["note", channel, messageId]);
    if (this.noteError) throw this.noteError;
    return `全文-${messageId}`;
  }
  outgoing(channel, fields) {
    return { messageId: `sent-${this.calls.length}`, channelId: channel.channelId, channelKind: channel.kind, senderId: "u-me", senderName: "測試帳號", contentType: "NONE", createdAt: Date.now(), ...fields };
  }
  textOptions = [];
  async sendText(channel, text, options) {
    this.calls.push(["text", channel, text]);
    this.textOptions.push(options);
    if (this.sendError) throw this.sendError;
    return this.outgoing(channel, { text, ...(options?.replyTo ? { replyTo: options.replyTo } : {}) });
  }
  async sendSticker(channel, packageId, stickerId) {
    this.calls.push(["sticker", channel, packageId, stickerId]);
    if (this.sendError) throw this.sendError;
    return this.outgoing(channel, { contentType: "STICKER", mediaId: `sticker-${stickerId}` });
  }
  mediaSent = [];
  async sendMedia(channel, media) {
    this.calls.push(["media", channel, media.mime, media.bytes.length]);
    this.mediaSent.push({ mime: media.mime, length: media.bytes.length, ...(media.filename !== undefined ? { filename: media.filename } : {}) });
    if (this.sendError) throw this.sendError;
    // LINE sends no live event for our own media, so the adapter returns the message to show.
    const video = media.mime.startsWith("video/");
    return this.outgoing(channel, { messageId: "9001", contentType: video ? "VIDEO" : "IMAGE", mediaId: "msg-9001" });
  }
  unsendError = undefined;
  async unsendMessage(channel, messageId) {
    this.calls.push(["unsend", channel, messageId]);
    if (this.unsendError) throw this.unsendError;
  }
  reactError = undefined;
  async react(channel, messageId, kind) {
    this.calls.push(["react", channel, messageId, kind]);
    if (this.reactError) throw this.reactError;
  }
  membershipError = undefined;
  membershipRole = undefined;
  async fetchMembership(channel) {
    this.calls.push(["membership", channel]);
    if (this.membershipError) throw this.membershipError;
    if (channel.kind === "group") return { memberId: "u-me" };
    return { memberId: this.ownMemberId, ...(this.membershipRole ? { role: this.membershipRole } : {}) };
  }
  removeError = undefined;
  async removeMember(channel, memberId, block) {
    this.calls.push(["remove", channel, memberId, block]);
    if (this.removeError) throw this.removeError;
  }
  deleteError = undefined;
  async deleteMessage(channel, messageId) {
    this.calls.push(["delete", channel, messageId]);
    if (this.deleteError) throw this.deleteError;
  }
}

async function freePort() {
  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

async function start(t, { restore = true, readReceipts = true, api = {} } = {}) {
  const port = await freePort();
  const root = await mkdtemp(join(tmpdir(), "linejs-hub-"));
  await writeFile(join(root, "index.html"), "<!doctype html><title>test</title>");
  const config = {
    server: { host: "127.0.0.1", port },
    history: { defaultLimit: 50 },
    chat: { sendReadReceipts: readReceipts },
    api: { enabled: false, chats: [], sendsPerMinute: 20, ...api },
    limits: { frameMaxBytes: 1024, textMaxLength: 20, sendsPerSecond: 5, uploadMaxBytes: 2048, uploadVideoMaxBytes: 8192, uploadFileMaxBytes: 4096, uploadsPerMinute: 3 },
  };
  const provider = new FakeProvider();
  provider.restoreResult = restore;
  const login = new LoginController(provider);
  const store = new ChatStore(500);
  const media = new MediaService(1024, provider);
  const apiTokens = new ApiTokenStore(join(root, "config.yaml"), config.api.token);
  const web = createWebServer(config, root, media, apiTokens);
  const hub = createHub({ server: web.server, authorizeUpgrade: web.authorizeUpgrade, authorizeApiUpgrade: web.authorizeApiUpgrade, apiTokens, config, login, provider, store, media, serverVersion: "test" });
  await new Promise((resolve) => web.server.listen(port, "127.0.0.1", resolve));
  t.after(async () => {
    hub.close();
    web.server.closeAllConnections();
    await new Promise((resolve) => web.server.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  const cookie = (await fetch(`http://127.0.0.1:${port}/`)).headers.get("set-cookie").split(";")[0];
  return { port, cookie, login, hub, provider, media, store, apiTokens, root };
}

function connect(port, headers, path = "/ws") {
  const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
  const frames = [];
  const waiters = [];
  socket.on("message", (data) => {
    const frame = JSON.parse(data.toString());
    frames.push(frame);
    for (const waiter of [...waiters]) waiter();
  });
  const until = (predicate, timeout = 2000) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout; saw ${frames.map((f) => f.type)}`)), timeout);
    const check = () => {
      const hit = frames.find(predicate);
      if (!hit) return;
      clearTimeout(timer);
      waiters.splice(waiters.indexOf(check), 1);
      resolve(hit);
    };
    waiters.push(check);
    check();
  });
  const opened = new Promise((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); socket.once("unexpected-response", (_, res) => reject(Object.assign(new Error("rejected"), { status: res.statusCode }))); });
  return { socket, frames, until, opened };
}

test("upgrade is refused for wrong Origin, missing cookie or wrong path", async (t) => {
  const { port, cookie } = await start(t);
  const origin = `http://127.0.0.1:${port}`;
  for (const headers of [{ Origin: "http://evil.example", Cookie: cookie }, { Origin: origin }, { Cookie: cookie }]) {
    await assert.rejects(connect(port, headers).opened, (error) => error.status === 403);
  }
  const wrongPath = new WebSocket(`ws://127.0.0.1:${port}/other`, { headers: { Origin: origin, Cookie: cookie } });
  await assert.rejects(new Promise((resolve, reject) => { wrongPath.once("open", resolve); wrongPath.once("error", reject); }));
});

test("behind a TLS-terminating proxy an https Origin for the same host gets in, any other host or scheme does not", async (t) => {
  const { port, cookie } = await start(t);
  const proxied = (origin) => connect(port, { Host: "line.example.com", Origin: origin, Cookie: cookie });
  const accepted = proxied("https://line.example.com");
  t.after(() => accepted.socket.close());
  await accepted.opened;
  for (const origin of ["https://evil.example", "https://line.example.com.evil.example", "ftp://line.example.com", "null"]) {
    await assert.rejects(proxied(origin).opened, (error) => error.status === 403, origin);
  }
});

test("a restored session receives ready state, profile, channels and cached messages on connect", async (t) => {
  const { port, cookie, login, hub } = await start(t);
  await login.restore();
  hub.handleMessage({ messageId: "m1", channelId: "c1", channelKind: "group", senderId: "u1", senderName: "小明", text: "你好", contentType: "NONE", createdAt: 1 }, "new");
  const client = connect(port, { Origin: `http://127.0.0.1:${port}`, Cookie: cookie });
  t.after(() => client.socket.close());
  await client.opened;
  const ready = await client.until((frame) => frame.type === "auth:ready");
  assert.deepEqual(ready.profile, { userId: "u-me", displayName: "測試帳號" });
  await client.until((frame) => frame.type === "channels" && frame.channels.some((channel) => channel.channelId === "c1"));
  const replayed = await client.until((frame) => frame.type === "messages");
  assert.equal(replayed.chatId, "c1");
  assert.deepEqual(replayed.messages.map((message) => message.text), ["你好"]);
  assert.equal(client.frames.some((frame) => frame.type === "message"), false, "cached messages arrive as one snapshot frame per chat, never one frame each");
  assert.equal(client.frames[0].type, "hello");
  assert.equal(client.frames[0].protocol, 2);
});

function seedLargeReplay(env) {
  env.provider.channels = Array.from({ length: 20 }, (_, index) => ({ channelId: `replay-${index}`, kind: "group", name: `Chat ${index}` }));
  env.store.setChannels(env.provider.channels);
  for (const { channelId } of env.provider.channels) {
    for (let index = 0; index < 500; index += 1) {
      env.store.upsert({
        messageId: `${channelId}-${index}`, channelId, channelKind: "group",
        senderId: "u1", senderName: "Sender", text: "x".repeat(2000), contentType: "NONE", createdAt: index,
      }, false);
    }
  }
}

test("large reconnect replay is chunked and completes before concurrent live edits and take-backs", async (t) => {
  const env = await start(t);
  await env.login.restore();
  seedLargeReplay(env);
  const client = connect(env.port, { Origin: `http://127.0.0.1:${env.port}`, Cookie: env.cookie });
  t.after(() => client.socket.close());
  let changed = false;
  client.socket.on("message", (data) => {
    if (changed || JSON.parse(data.toString()).type !== "messages") return;
    changed = true;
    const original = env.store.get("replay-19-0", "replay-19");
    env.hub.handleMessage({ ...original, text: "edited during replay" }, "edit");
    env.hub.handleUnsend("replay-19", "replay-19-1");
    env.hub.handleMessage({ ...original, messageId: "live", text: "live during replay", createdAt: 501 }, "new");
  });
  await client.opened;
  await client.until((frame) => frame.type === "message" && frame.message.messageId === "live", 15_000);
  const snapshots = client.frames.filter((frame) => frame.type === "messages");
  assert.equal(snapshots.reduce((sum, frame) => sum + frame.messages.length, 0), 10_000);
  assert.equal(new Set(snapshots.flatMap((frame) => frame.messages.map((message) => message.messageId))).size, 10_000);
  assert.ok(snapshots.length > 20, "a chat's megabyte snapshot must be split into bounded batches");
  assert.ok(snapshots.every((frame) => Buffer.byteLength(JSON.stringify(frame)) <= 256 * 1024));
  assert.ok(snapshots.reduce((sum, frame) => sum + Buffer.byteLength(JSON.stringify(frame)), 0) > 20_000_000);
  assert.equal(client.socket.readyState, WebSocket.OPEN);
  const lastSnapshot = client.frames.findLastIndex((frame) => frame.type === "messages");
  assert.ok(client.frames.findIndex((frame) => frame.type === "message:edit") > lastSnapshot);
  assert.ok(client.frames.findIndex((frame) => frame.type === "message:unsend") > lastSnapshot);
  // Apply the browser's merge/replace semantics, rather than merely asserting frame wiring.
  const messages = new Map();
  for (const frame of client.frames) {
    if (frame.type === "messages") for (const message of frame.messages) messages.set(message.messageId, message);
    if (frame.type === "message" || frame.type === "message:edit") messages.set(frame.message.messageId, frame.message);
    if (frame.type === "message:unsend") messages.set(frame.messageId, { messageId: frame.messageId, unsent: true });
  }
  assert.equal(messages.size, 10_001);
  assert.equal(messages.get("replay-19-0").text, "edited during replay");
  assert.equal(messages.get("replay-19-1").unsent, true);
  assert.equal(messages.get("replay-19-1").text, undefined);
  assert.equal(messages.get("live").text, "live during replay");
  assert.equal(client.frames.filter((frame) => frame.type === "message:edit").length, 1);
  assert.equal(client.frames.filter((frame) => frame.type === "message:unsend").length, 1);
});

test("logout cancels pending replay and events before a new account becomes ready", async (t) => {
  const env = await start(t);
  await env.login.restore();
  seedLargeReplay(env);
  const client = connect(env.port, { Origin: `http://127.0.0.1:${env.port}`, Cookie: env.cookie });
  t.after(() => client.socket.close());
  let logout;
  client.socket.on("message", (data) => {
    if (logout || JSON.parse(data.toString()).type !== "messages") return;
    const original = env.store.get("replay-19-0", "replay-19");
    env.hub.handleMessage({ ...original, text: "must be discarded" }, "edit");
    logout = env.login.logout();
  });
  await client.opened;
  await client.until((frame) => frame.type === "auth:state" && frame.state === "idle", 10_000);
  await logout;
  await env.login.restore();
  const fresh = { messageId: "fresh", channelId: "c1", channelKind: "group", senderId: "u1", senderName: "Sender", text: "new account", contentType: "NONE", createdAt: 1 };
  env.hub.handleMessage(fresh, "new");
  await client.until((frame) => frame.type === "message" && frame.message.messageId === "fresh");
  const idle = client.frames.findIndex((frame) => frame.type === "auth:state" && frame.state === "idle");
  assert.equal(client.frames.slice(idle + 1).some((frame) => frame.type === "messages" || frame.type === "message:edit"), false);
  assert.ok(client.frames.filter((frame) => frame.type === "messages").reduce((sum, frame) => sum + frame.messages.length, 0) < 10_000);
  assert.equal(env.store.get("replay-19-0", "replay-19"), undefined);
});

test("server close cancels a large replay instead of flushing the remaining snapshots", async (t) => {
  const env = await start(t);
  await env.login.restore();
  seedLargeReplay(env);
  const client = connect(env.port, { Origin: `http://127.0.0.1:${env.port}`, Cookie: env.cookie });
  let stopped = false;
  client.socket.on("message", (data) => {
    if (stopped || JSON.parse(data.toString()).type !== "messages") return;
    stopped = true;
    env.hub.close();
  });
  const closed = new Promise((resolve) => client.socket.once("close", resolve));
  await client.opened;
  assert.equal(await closed, 1001);
  assert.ok(client.frames.filter((frame) => frame.type === "messages").reduce((sum, frame) => sum + frame.messages.length, 0) < 10_000);
});

test("a paused replay consumer cannot build an unbounded live-event queue", async (t) => {
  const env = await start(t);
  await env.login.restore();
  seedLargeReplay(env);
  const client = connect(env.port, { Origin: `http://127.0.0.1:${env.port}`, Cookie: env.cookie });
  t.after(() => client.socket.terminate());
  let flooded = false;
  client.socket.on("message", (data) => {
    if (flooded || JSON.parse(data.toString()).type !== "messages") return;
    flooded = true;
    client.socket.pause();
    const original = env.store.get("replay-19-499", "replay-19");
    for (let index = 0; index < 2500; index += 1) {
      env.hub.handleMessage({ ...original, text: `${index}:${"y".repeat(2000)}` }, "edit");
    }
    client.socket.resume();
  });
  const closed = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("slow consumer was not disconnected")), 10_000);
    client.socket.once("close", (code) => { clearTimeout(timer); resolve(code); });
  });
  await client.opened;
  assert.equal(await closed, 1006);
  assert.ok(client.frames.filter((frame) => frame.type === "messages").reduce((sum, frame) => sum + frame.messages.length, 0) < 10_000);
});

test("a receiver that stops reading replay is disconnected when its write makes no progress", async (t) => {
  const env = await start(t);
  await env.login.restore();
  seedLargeReplay(env);
  const realTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const client = connect(env.port, { Origin: `http://127.0.0.1:${env.port}`, Cookie: env.cookie });
  t.after(() => client.socket.terminate());
  const paused = new Promise((resolve) => {
    const onMessage = (data) => {
      if (JSON.parse(data.toString()).type !== "messages") return;
      client.socket.off("message", onMessage);
      client.socket.pause();
      t.mock.timers.enable({ apis: ["setTimeout"] });
      resolve();
    };
    client.socket.on("message", onMessage);
  });
  const closed = new Promise((resolve, reject) => {
    const timer = realTimeout(() => reject(new Error("stalled replay was not disconnected")), 10_000);
    client.socket.once("close", (code) => { realClearTimeout(timer); resolve(code); });
  });
  await client.opened;
  await paused;
  // Real I/O must first fill the receiver's TCP window; advancing time alone does not do that.
  await new Promise((resolve) => realTimeout(resolve, 500));
  t.mock.timers.tick(30_001);
  client.socket.resume();
  assert.equal(await closed, 1006);
  assert.ok(client.frames.filter((frame) => frame.type === "messages").reduce((sum, frame) => sum + frame.messages.length, 0) < 10_000);
});

test("live messages broadcast once; duplicates are suppressed and edits arrive as message:edit", async (t) => {
  const { port, cookie, login, hub } = await start(t);
  await login.restore();
  const client = connect(port, { Origin: `http://127.0.0.1:${port}`, Cookie: cookie });
  t.after(() => client.socket.close());
  await client.opened;
  await client.until((frame) => frame.type === "auth:ready");
  const message = { messageId: "m1", channelId: "c1", channelKind: "group", senderId: "u1", senderName: "小明", text: "第一版", contentType: "NONE", createdAt: 10 };
  hub.handleMessage(message, "new");
  hub.handleMessage(message, "new");
  hub.handleMessage({ ...message, text: "第二版" }, "edit");
  const edited = await client.until((frame) => frame.type === "message:edit");
  assert.equal(edited.message.text, "第二版");
  assert.equal(client.frames.filter((frame) => frame.type === "message").length, 1);
});

test("QR and PIN go only to the socket that asked; other sockets see state changes only", async (t) => {
  const { port, cookie, login, provider } = await start(t, { restore: false });
  await login.restore();
  const headers = { Origin: `http://127.0.0.1:${port}`, Cookie: cookie };
  const asker = connect(port, headers);
  const observer = connect(port, headers);
  t.after(() => { asker.socket.close(); observer.socket.close(); });
  await Promise.all([asker.opened, observer.opened]);
  await asker.until((frame) => frame.type === "auth:state" && frame.state === "idle");
  await observer.until((frame) => frame.type === "auth:state" && frame.state === "idle");
  asker.socket.send(JSON.stringify({ type: "auth:start" }));
  await observer.until((frame) => frame.type === "auth:state" && frame.state === "authenticating");
  provider.callbacks.onQRUrl("https://example.invalid/test-only-qr");
  provider.callbacks.onPinCode("654321");
  await asker.until((frame) => frame.type === "auth:pin");
  assert.ok(asker.frames.some((frame) => frame.type === "auth:qr"));
  assert.ok(!observer.frames.some((frame) => frame.type === "auth:qr" || frame.type === "auth:pin"));
  asker.socket.send(JSON.stringify({ type: "auth:start" }));
  const refused = await asker.until((frame) => frame.type === "error");
  assert.equal(refused.code, "LOGIN_UNAVAILABLE");
  provider.finish();
  await observer.until((frame) => frame.type === "auth:ready");
});

test("malformed, unknown and oversized frames are rejected without leaking details", async (t) => {
  const { port, cookie, login } = await start(t);
  await login.restore();
  const client = connect(port, { Origin: `http://127.0.0.1:${port}`, Cookie: cookie });
  await client.opened;
  client.socket.send("not json");
  assert.equal((await client.until((frame) => frame.type === "error")).code, "INVALID_REQUEST");
  client.socket.send(JSON.stringify({ type: "history:purge" }));
  assert.equal((await client.until((frame) => frame.code === "UNKNOWN_TYPE")).message, "不支援的請求類型。");
  const closed = new Promise((resolve) => client.socket.once("close", resolve));
  client.socket.send(JSON.stringify({ type: "ping", pad: "x".repeat(2048) }));
  assert.equal(await closed, 1009);
});

test("logout clears cached chat, returns every client to idle and reports an unconfirmed remote logout", async (t) => {
  const { port, cookie, login, hub, provider } = await start(t);
  await login.restore();
  hub.handleMessage({ messageId: "m1", channelId: "c1", channelKind: "group", senderId: "u1", senderName: "小明", text: "舊帳號訊息", contentType: "NONE", createdAt: 1 }, "new");
  const headers = { Origin: `http://127.0.0.1:${port}`, Cookie: cookie };
  const first = connect(port, headers);
  const second = connect(port, headers);
  t.after(() => { first.socket.close(); second.socket.close(); });
  await Promise.all([first.opened, second.opened]);
  await first.until((frame) => frame.type === "messages");
  provider.logoutResult = { remoteRevoked: false };
  first.socket.send(JSON.stringify({ type: "auth:logout" }));
  await second.until((frame) => frame.type === "auth:state" && frame.state === "idle");
  const warning = await second.until((frame) => frame.type === "error");
  assert.equal(warning.code, "LOGOUT_REMOTE_UNCONFIRMED");
  assert.equal(login.state, "idle");
  // A client connecting afterwards must see nothing from the previous account.
  const late = connect(port, headers);
  t.after(() => late.socket.close());
  await late.opened;
  await late.until((frame) => frame.type === "auth:state" && frame.state === "idle");
  assert.ok(!late.frames.some((frame) => frame.type === "message" || frame.type === "messages" || frame.type === "channels" || frame.type === "auth:ready"));
});

test("logout is refused when nobody is signed in; a failing logout ends in error without leaking details", async (t) => {
  const idle = await start(t, { restore: false });
  await idle.login.restore();
  const stranger = connect(idle.port, { Origin: `http://127.0.0.1:${idle.port}`, Cookie: idle.cookie });
  t.after(() => stranger.socket.close());
  await stranger.opened;
  await stranger.until((frame) => frame.type === "auth:state" && frame.state === "idle");
  stranger.socket.send(JSON.stringify({ type: "auth:logout" }));
  assert.equal((await stranger.until((frame) => frame.type === "error")).code, "LOGOUT_UNAVAILABLE");

  const { port, cookie, login, provider } = await start(t);
  await login.restore();
  provider.logoutError = new Error("session.json write failed: /secret/path");
  const client = connect(port, { Origin: `http://127.0.0.1:${port}`, Cookie: cookie });
  t.after(() => client.socket.close());
  await client.opened;
  await client.until((frame) => frame.type === "auth:ready");
  client.socket.send(JSON.stringify({ type: "auth:logout" }));
  const failure = await client.until((frame) => frame.code === "LOGOUT_FAILED");
  assert.ok(!JSON.stringify(failure).includes("secret"));
  assert.equal(login.state, "error");
  assert.equal(login.canLogout(), false);
});

test("built assets may be kept by the browser for good; the page and anything outside the web root may not", async (t) => {
  const { port, root } = await start(t);
  await mkdir(join(root, "assets"));
  await writeFile(join(root, "assets", "index-abc123.js"), "console.log(1)");
  const asset = await fetch(`http://127.0.0.1:${port}/assets/index-abc123.js`);
  assert.equal(asset.status, 200);
  assert.equal(asset.headers.get("cache-control"), "public, max-age=31536000, immutable");
  const page = await fetch(`http://127.0.0.1:${port}/`);
  assert.equal(page.headers.get("cache-control"), "no-store");
  assert.equal((await fetch(`http://127.0.0.1:${port}/assets/..%2F..%2Fetc%2Fpasswd`)).status, 404);
});

test("static HEAD preserves page and asset headers without a response body", async (t) => {
  const { port, root, cookie } = await start(t);
  await mkdir(join(root, "assets"));
  await writeFile(join(root, "assets", "index-abc123.js"), "console.log(1)");
  for (const path of ["/", "/index.html", "/assets/index-abc123.js"]) {
    const url = `http://127.0.0.1:${port}${path}`;
    const get = await fetch(url);
    assert.equal(get.status, 200);
    await get.arrayBuffer();
    const head = await fetch(url, { method: "HEAD" });
    assert.equal(head.status, 200, path);
    assert.equal(await head.text(), "", path);
    for (const header of ["content-type", "cache-control", "set-cookie", "x-content-type-options", "referrer-policy", "content-security-policy"]) {
      assert.equal(head.headers.get(header), get.headers.get(header), `${path}: ${header}`);
    }
    assert.equal(head.headers.get("content-type"), path.startsWith("/assets/") ? "text/javascript; charset=utf-8" : "text/html; charset=utf-8");
    assert.equal(head.headers.get("cache-control"), path.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-store");
    assert.equal(head.headers.get("set-cookie"), path.startsWith("/assets/") ? null : `${cookie}; HttpOnly; SameSite=Strict; Path=/`);
  }
});

test("static HEAD rejects missing files, directories, escaped symlinks and cross-site requests", async (t) => {
  const { port, root } = await start(t);
  await mkdir(join(root, "directory.js"));
  const outside = await mkdtemp(join(tmpdir(), "linejs-static-outside-"));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await writeFile(join(outside, "secret.js"), "private");
  await symlink(join(outside, "secret.js"), join(root, "escape.js"));
  for (const path of ["/missing.js", "/directory.js", "/escape.js"]) {
    for (const method of ["GET", "HEAD"]) {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, { method });
      assert.equal(response.status, 404, `${method} ${path}`);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(response.headers.get("set-cookie"), null);
      if (method === "HEAD") assert.equal(await response.text(), "");
      else assert.deepEqual(await response.json(), { code: "NOT_FOUND" });
    }
  }
  const forbidden = await fetch(`http://127.0.0.1:${port}/`, { method: "HEAD", headers: { "Sec-Fetch-Site": "cross-site" } });
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.headers.get("set-cookie"), null);
  assert.equal(await forbidden.text(), "");
});

test("media route serves stickers only to the browser that holds the cookie and only for valid ids", async (t) => {
  const { port, cookie } = await start(t);
  const base = `http://127.0.0.1:${port}/media/`;
  const ok = await fetch(`${base}sticker-123`, { headers: { Cookie: cookie } });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("content-type"), "image/png");
  assert.equal(ok.headers.get("x-content-type-options"), "nosniff");
  assert.equal(await ok.text(), "png-123");
  assert.equal((await fetch(`${base}sticker-123`)).status, 404, "no cookie");
  assert.equal((await fetch(`${base}sticker-123`, { headers: { Cookie: "linejs_browser=" + "0".repeat(64) } })).status, 404, "wrong cookie");
  for (const malformed of [cookie.slice(0, -1), cookie + "0", cookie + "zz", "linejs_browser=" + "A".repeat(64), cookie.slice(0, -1) + "g"]) {
    assert.equal((await fetch(`${base}sticker-123`, { headers: { Cookie: malformed } })).status, 404, "malformed cookie");
  }
  for (const bad of ["..%2F..%2Fsession.json", "sticker-12-x", "sticker-", "image-1"]) {
    assert.equal((await fetch(base + bad, { headers: { Cookie: cookie } })).status, 404, bad);
  }
  assert.equal((await fetch(`${base}sticker-404`, { headers: { Cookie: cookie } })).status, 404);
  const broken = await fetch(`${base}sticker-500`, { headers: { Cookie: cookie } });
  assert.equal(broken.status, 502);
  assert.deepEqual(await broken.json(), { code: "MEDIA_UNAVAILABLE" });
  assert.equal((await fetch(`${base}sticker-123`, { method: "POST", headers: { Cookie: cookie } })).status, 405);
});

async function signedIn(t, options) {
  const env = await start(t, options);
  await env.login.restore();
  const client = connect(env.port, { Origin: `http://127.0.0.1:${env.port}`, Cookie: env.cookie });
  t.after(() => client.socket.close());
  await client.opened;
  await client.until((frame) => frame.type === "channels" && frame.channels.some((channel) => channel.channelId === CHAT));
  const request = (frame) => client.socket.send(JSON.stringify(frame));
  return { ...env, client, request };
}

test("a refresh that finds the same list sends no channels frame; a changed one does", async (t) => {
  const env = await signedIn(t);
  const count = () => env.client.frames.filter((frame) => frame.type === "channels").length;
  const before = count();
  env.request({ type: "channels:refresh" });
  env.request({ type: "ping" });
  await env.client.until((frame) => frame.type === "pong");
  await settle();
  assert.equal(count(), before, "nothing changed: pages keep their rows");
  env.provider.channels = [...env.provider.channels, { channelId: OTHER, kind: "group", name: "新群" }];
  env.request({ type: "channels:refresh" });
  await env.client.until((frame) => frame.type === "channels" && frame.channels.some((channel) => channel.channelId === OTHER));
  assert.equal(count(), before + 1);
});

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 7)]);

async function upload(env, body, headers = {}) {
  return fetch(`http://127.0.0.1:${env.port}/media/upload`, {
    method: "POST",
    headers: { Cookie: env.cookie, Origin: `http://127.0.0.1:${env.port}`, "Content-Type": "image/png", ...headers },
    body,
  });
}

const older = (id, createdAt) => ({ messageId: id, channelId: CHAT, channelKind: "group", senderId: "u1", senderName: "小明", text: `舊訊息 ${id}`, contentType: "NONE", createdAt });

test("history is fetched with the default or requested limit, paged by cursor, and kept in memory for reconnects", async (t) => {
  const env = await signedIn(t);
  env.provider.history = { messages: [older("h1", 10), older("h2", 20)], hasMore: true, cursor: "123:456" };
  env.request({ type: "history:fetch", requestId: "r1", chatId: CHAT });
  const page = await env.client.until((frame) => frame.type === "history" && frame.requestId === "r1");
  assert.deepEqual(page.messages.map((message) => message.messageId), ["h1", "h2"]);
  assert.equal(page.hasMore, true);
  assert.equal(page.cursor, "123:456");
  env.request({ type: "history:fetch", requestId: "r2", chatId: CHAT, limit: 20, before: "123:456" });
  await env.client.until((frame) => frame.type === "history" && frame.requestId === "r2");
  const historyCalls = env.provider.calls.filter(([kind]) => kind === "history");
  assert.deepEqual(historyCalls.map(([, , limit, before]) => [limit, before]), [[50, undefined], [20, "123:456"]]);
  assert.deepEqual(historyCalls[0][1], { channelId: CHAT, kind: "group" });

  const late = connect(env.port, { Origin: `http://127.0.0.1:${env.port}`, Cookie: env.cookie });
  t.after(() => late.socket.close());
  await late.opened;
  await late.until((frame) => frame.type === "messages" && frame.messages.some((message) => message.messageId === "h2"));
});

test("history refresh removes cancelled reactions from the cache and every page", async (t) => {
  const env = await signedIn(t);
  const message = older("701", 10);
  env.hub.handleMessage({ ...message, reactions: { counts: { LOVE: 1 }, mine: "LOVE" } }, "new");
  env.provider.history = { messages: [message], hasMore: false };
  env.request({ type: "history:fetch", requestId: "cancelled", chatId: CHAT });
  const page = await env.client.until((frame) => frame.requestId === "cancelled");
  assert.equal(page.messages[0].reactions, undefined);
  assert.equal(env.store.get("701", CHAT).reactions, undefined);
  assert.deepEqual(await env.client.until((frame) => frame.type === "message:reactions"), { type: "message:reactions", chatId: CHAT, messageId: "701" });
});

test("requests from a signed-out account cannot populate a later login", async (t) => {
  for (const operation of ["history", "send", "stickers", "channels"]) {
    await t.test(operation, async (t) => {
      const env = await signedIn(t);
      let started;
      const beginning = new Promise((resolve) => { started = resolve; });
      let finish;
      const pending = new Promise((resolve) => { finish = resolve; });
      const message = older("701", 10);
      const frame = operation === "history" ? { type: "history:fetch", requestId: "old-history", chatId: CHAT }
        : operation === "send" ? { type: "message:send", requestId: "old-send", chatId: CHAT, text: "old" }
        : operation === "stickers" ? { type: "stickers:list", requestId: "old-stickers" }
        : { type: "channels:refresh" };
      const method = operation === "history" ? "fetchHistory" : operation === "send" ? "sendText" : operation === "stickers" ? "fetchStickerPackages" : "fetchChannels";
      const original = env.provider[method].bind(env.provider);
      env.provider[method] = () => { started(); return pending; };
      env.request(frame);
      await beginning;
      await env.login.logout();
      env.provider[method] = original;
      env.provider.channels = [{ channelId: CHAT, kind: "group", name: "新帳號群組" }];
      await env.login.restore();
      await settle();
      finish(operation === "history" ? { messages: [message], hasMore: false }
        : operation === "send" ? message : operation === "stickers" ? [{ packageId: 1, title: "舊帳號貼圖", stickerIds: [1] }]
        : [{ channelId: CHAT, kind: "group", name: "舊帳號群組" }]);
      await settle();
      assert.equal(env.store.get("701", CHAT), undefined);
      assert.equal(env.store.channelOf(CHAT).name, "新帳號群組");
      assert.equal(env.client.frames.some((frame) => frame.requestId?.startsWith("old-")), false);
    });
  }
});

test("late account mutations and receipts cannot change the next login", async (t) => {
  for (const operation of ["unsend", "react", "read", "read-range"]) {
    await t.test(operation, async (t) => {
      const env = await signedIn(t);
      const message = { ...older("701", 10), senderId: "u-me" };
      env.hub.handleMessage(message, "new");
      let started;
      const beginning = new Promise((resolve) => { started = resolve; });
      let finish;
      const pending = new Promise((resolve) => { finish = resolve; });
      const method = operation === "unsend" ? "unsendMessage" : operation === "react" ? "react" : operation === "read" ? "markRead" : "fetchReadPositions";
      const original = env.provider[method].bind(env.provider);
      env.provider[method] = () => { started(); return pending; };
      env.request(operation === "unsend" ? { type: "message:unsend", requestId: "old-unsend", chatId: CHAT, messageId: "701" }
        : operation === "react" ? { type: "message:react", requestId: "old-react", chatId: CHAT, messageId: "701", reaction: "LOVE" }
        : operation === "read" ? { type: "chat:read", chatId: CHAT, messageId: "701" }
        : { type: "history:fetch", requestId: "old-history", chatId: CHAT });
      await beginning;
      await env.login.logout();
      env.provider[method] = original;
      env.provider.channels = [{ channelId: CHAT, kind: "group", name: "新帳號群組", unreadCount: 3 }];
      await env.login.restore();
      await settle();
      env.hub.handleMessage(message, "new");
      if (operation === "read-range") {
        env.hub.handleRead(CHAT, { readerId: "u-new", messageId: "701" });
        await settle();
      }
      const at = env.client.frames.length;
      finish(operation === "read-range" ? [{ readerId: "u-old", messageId: "701" }] : undefined);
      await settle();
      assert.equal(env.store.get("701", CHAT).unsent, undefined);
      assert.equal(env.store.get("701", CHAT).reactions, undefined);
      assert.equal(env.store.channelOf(CHAT).unreadCount, 3);
      assert.equal(env.client.frames.slice(at).some((frame) => ["read", "message:reactions", "message:unsend"].includes(frame.type)), false);
    });
  }
});

test("malformed history requests are refused before LINE is contacted; failures never leak internals", async (t) => {
  const env = await signedIn(t);
  const bad = [
    { requestId: "a1", chatId: CHAT, limit: 0 }, { requestId: "a2", chatId: CHAT, limit: 101 }, { requestId: "a3", chatId: CHAT, limit: 1.5 },
    { requestId: "a4", chatId: CHAT, before: "x y" }, { requestId: "a5", chatId: CHAT, before: 5 }, { requestId: "a6", chatId: "../etc" }, { chatId: CHAT },
  ];
  for (const frame of bad) env.request({ type: "history:fetch", ...frame });
  await env.client.until(() => env.client.frames.filter((frame) => frame.code === "INVALID_REQUEST").length === bad.length);
  assert.equal(env.client.frames.filter((frame) => frame.code === "INVALID_REQUEST").length, bad.length);
  assert.ok(env.client.frames.some((frame) => frame.code === "INVALID_REQUEST" && frame.requestId === "a2"));
  assert.equal(env.provider.calls.length, 0);

  env.request({ type: "history:fetch", requestId: "u1", chatId: `c${"b".repeat(32)}` });
  assert.equal((await env.client.until((frame) => frame.requestId === "u1")).code, "UNKNOWN_CHAT");
  assert.equal(env.provider.calls.length, 0);

  const logs = [];
  t.mock.method(console, "error", (...args) => logs.push(args));
  env.provider.historyError = Object.assign(new Error("LINE said no: token=secret-token"), { name: "secret-name" });
  env.request({ type: "history:fetch", requestId: "f1", chatId: CHAT });
  const failure = await env.client.until((frame) => frame.requestId === "f1");
  assert.equal(failure.code, "HISTORY_FAILED");
  assert.ok(!JSON.stringify(failure).includes("secret"));
  assert.deepEqual(logs, [["HISTORY_FAILED"]], "neither upstream error names nor messages may reach local logs");
});

test("text and sticker sends are validated, acknowledged to the sender and shown to every client once", async (t) => {
  const env = await signedIn(t);
  const other = connect(env.port, { Origin: `http://127.0.0.1:${env.port}`, Cookie: env.cookie });
  t.after(() => other.socket.close());
  await other.opened;
  await other.until((frame) => frame.type === "auth:ready");

  env.request({ type: "message:send", requestId: "t1", chatId: CHAT, text: "哈囉" });
  const ack = await env.client.until((frame) => frame.type === "sent" && frame.requestId === "t1");
  const shown = await other.until((frame) => frame.type === "message" && frame.message.text === "哈囉");
  assert.equal(shown.message.messageId, ack.messageId);
  assert.ok(!other.frames.some((frame) => frame.type === "sent"), "the ack is for the sender only");

  env.request({ type: "message:send", requestId: "s1", chatId: CHAT, sticker: { packageId: 11537, stickerId: 52002734 } });
  await env.client.until((frame) => frame.type === "sent" && frame.requestId === "s1");
  assert.deepEqual(env.provider.calls.slice(-1)[0].slice(2), [11537, 52002734]);

  const before = env.provider.calls.length;
  const refused = [
    { requestId: "b1", text: "x".repeat(21) },
    { requestId: "b4", text: "hi", sticker: { packageId: 1, stickerId: 1 } },
    { requestId: "c2", mediaId: "../../session.json" },
  ];
  // The full validation matrix lives in requests.test.mjs; every frame here also spends send budget.
  for (const frame of refused) env.request({ type: "message:send", chatId: CHAT, ...frame });
  await env.client.until((frame) => frame.requestId === "c2");
  assert.equal(env.client.frames.filter((frame) => frame.code === "INVALID_REQUEST").length, refused.length);
  assert.equal(env.provider.calls.length, before, "nothing invalid reaches LINE");
});

test("a failed send reports a generic error for its request id and the sending rate is capped per connection", async (t) => {
  const env = await signedIn(t);
  env.request({ type: "message:send", requestId: "n1", chatId: `c${"b".repeat(32)}`, text: "hi" });
  assert.equal((await env.client.until((frame) => frame.requestId === "n1")).code, "UNKNOWN_CHAT");
  env.provider.sendError = new Error("LINE rejected: access token abc123");
  env.request({ type: "message:send", requestId: "e1", chatId: CHAT, text: "hi" });
  const failure = await env.client.until((frame) => frame.requestId === "e1");
  assert.equal(failure.code, "SEND_FAILED");
  assert.ok(!JSON.stringify(failure).includes("abc123"));
  assert.ok(!env.client.frames.some((frame) => frame.type === "message" && frame.message.text === "hi"), "a failed send is never shown as delivered");

  env.provider.sendError = undefined;
  for (let index = 0; index < 8; index += 1) env.request({ type: "message:send", requestId: `burst${index}`, chatId: CHAT, text: `m${index}` });
  await env.client.until((frame) => frame.requestId === "burst7");
  const limited = env.client.frames.filter((frame) => frame.code === "RATE_LIMITED");
  assert.ok(limited.length >= 3, "more than 5 sends per second are refused");
  assert.ok(limited.every((frame) => frame.requestId?.startsWith("burst")));
  assert.ok(env.provider.calls.filter(([kind]) => kind === "text").length <= 5 + 1);
});

test("an uploaded image is sent once; unknown, expired or reused uploads are refused", async (t) => {
  const env = await signedIn(t);
  const response = await upload(env, PNG);
  assert.equal(response.status, 200);
  const { mediaId } = await response.json();
  assert.match(mediaId, /^upload-[a-f0-9]{32}$/);

  env.request({ type: "message:send", requestId: "i1", chatId: CHAT, mediaId });
  const ack = await env.client.until((frame) => frame.type === "sent" && frame.requestId === "i1");
  assert.equal(ack.messageId, "9001");
  const shown = await env.client.until((frame) => frame.type === "message" && frame.message.messageId === "9001");
  assert.equal(shown.message.contentType, "IMAGE");
  assert.equal(shown.message.mediaId, "msg-9001", "the sender's own image appears in the chat without waiting for a live event");
  assert.deepEqual(env.provider.calls.slice(-1)[0], ["media", { channelId: CHAT, kind: "group" }, "image/png", PNG.length]);

  env.request({ type: "message:send", requestId: "i2", chatId: CHAT, mediaId });
  assert.equal((await env.client.until((frame) => frame.requestId === "i2")).code, "UPLOAD_EXPIRED");
  env.request({ type: "message:send", requestId: "i3", chatId: CHAT, mediaId: `upload-${"0".repeat(32)}` });
  assert.equal((await env.client.until((frame) => frame.requestId === "i3")).code, "UPLOAD_EXPIRED");

  const kept = (await (await upload(env, PNG)).json()).mediaId;
  env.provider.sendError = new Error("down");
  env.request({ type: "message:send", requestId: "i4", chatId: CHAT, mediaId: kept });
  assert.equal((await env.client.until((frame) => frame.requestId === "i4")).code, "SEND_FAILED");
  env.provider.sendError = undefined;
  env.request({ type: "message:send", requestId: "i5", chatId: CHAT, mediaId: kept });
  await env.client.until((frame) => frame.type === "sent" && frame.requestId === "i5");
});

test("the upload route only accepts same-origin, cookie-bound, real, small images at a limited rate", async (t) => {
  const env = await start(t);
  assert.equal((await upload(env, PNG, { Cookie: "" })).status, 403, "no cookie");
  assert.equal((await upload(env, PNG, { Origin: "http://evil.example" })).status, 403, "foreign origin");
  assert.equal((await upload(env, PNG, { "Content-Type": "text/plain" })).status, 415);
  assert.equal((await upload(env, Buffer.alloc(3000, 1))).status, 413, "over the configured size");
  const fake = await upload(env, Buffer.from("<svg onload=alert(1)>"));
  assert.equal(fake.status, 400, "contents are sniffed, the declared type is not trusted");
  assert.deepEqual(await fake.json(), { code: "INVALID_MEDIA" });
  for (const bytes of [Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]), Buffer.from("GIF89a....")]) {
    assert.equal((await upload(env, bytes, { "Content-Type": "image/jpeg" })).status, 200);
  }
  // 3 counted attempts (1 invalid + 2 accepted) exhaust the budget of 3 per minute.
  const limited = await upload(env, PNG);
  assert.equal(limited.status, 429);
  assert.deepEqual(await limited.json(), { code: "RATE_LIMITED" });
});

/** The smallest thing that sniffs as a video: an `ftyp` box with the given brand. */
const video = (brand, extra = 0) => Buffer.concat([Buffer.from([0, 0, 0, 16]), Buffer.from("ftyp"), Buffer.from(brand), Buffer.alloc(4 + extra, 1)]);

test("videos are accepted by content, with their own size budget, and sent as media", async (t) => {
  const env = await signedIn(t);
  const mp4 = await upload(env, video("isom"), { "Content-Type": "video/mp4" });
  assert.equal(mp4.status, 200);
  const mov = await upload(env, video("qt  ", 5000), { "Content-Type": "video/quicktime" });
  assert.equal(mov.status, 200, "a video may exceed the image limit (2048) up to its own limit (8192)");
  env.request({ type: "message:send", requestId: "v1", chatId: CHAT, mediaId: (await mov.json()).mediaId });
  await env.client.until((frame) => frame.type === "sent" && frame.requestId === "v1");
  assert.deepEqual(env.provider.calls.slice(-1)[0], ["media", { channelId: CHAT, kind: "group" }, "video/quicktime", 5016]);
  const shown = await env.client.until((frame) => frame.type === "message" && frame.message.messageId === "9001");
  assert.equal(shown.message.contentType, "VIDEO");
});

test("an upload is judged by its bytes: pictures never pass the image limit as videos, and non-video MP4 family files are refused", async (t) => {
  const env = await signedIn(t);
  const bigPng = Buffer.concat([PNG, Buffer.alloc(3000)]);
  assert.equal((await upload(env, bigPng, { "Content-Type": "video/mp4" })).status, 413, "declared as a video, still a picture over 2048");
  assert.equal((await upload(env, Buffer.alloc(9000, 1), { "Content-Type": "video/mp4" })).status, 413, "over the video limit");
  assert.equal((await upload(env, video("isom"), { "Content-Type": "image/png" })).status, 200, "the declared type only picks the size budget");
});

test("opening a chat reports where others have read, once; a failing lookup does not spoil the history page", async (t) => {
  const env = await signedIn(t);
  env.provider.history = { messages: [older("h1", 10)], hasMore: true, cursor: "1:2" };
  env.provider.readPositions = [{ readerId: "u1", messageId: "100" }, { readerId: "u2", messageId: "90" }];
  env.request({ type: "history:fetch", requestId: "r1", chatId: CHAT });
  const read = await env.client.until((frame) => frame.type === "read");
  assert.deepEqual(read, { type: "read", chatId: CHAT, positions: env.provider.readPositions });
  env.request({ type: "history:fetch", requestId: "r2", chatId: CHAT, before: "1:2" });
  await env.client.until((frame) => frame.type === "history" && frame.requestId === "r2");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(env.client.frames.filter((frame) => frame.type === "read").length, 1, "older pages do not re-query receipts");

  env.provider.readError = new Error("token=secret-token");
  env.request({ type: "history:fetch", requestId: "r3", chatId: CHAT });
  const page = await env.client.until((frame) => frame.type === "history" && frame.requestId === "r3");
  assert.equal(page.messages.length, 1);
  await new Promise((resolve) => setTimeout(resolve, 50));
  // The failed lookup adds nothing new, but what was already known is still replayed.
  const reads = env.client.frames.filter((frame) => frame.type === "read");
  assert.equal(reads.length, 2);
  assert.deepEqual(reads[1].positions, reads[0].positions);
  assert.ok(!env.client.frames.some((frame) => frame.type === "error"));
});

test("opening the same chat again right away shares one LINE read-range lookup", async (t) => {
  const env = await signedIn(t);
  env.provider.readPositions = [{ readerId: "u1", messageId: "100" }];
  env.request({ type: "history:fetch", requestId: "r1", chatId: CHAT });
  env.request({ type: "history:fetch", requestId: "r2", chatId: CHAT });
  await env.client.until(() => env.client.frames.filter((frame) => frame.type === "read").length === 2);
  assert.equal(env.provider.calls.filter(([kind]) => kind === "read-range").length, 1);
});

test("live read events reach the browser only for chats the account has", async (t) => {
  const env = await signedIn(t);
  env.hub.handleRead(`c${"b".repeat(32)}`, { readerId: "u1", messageId: "5" });
  env.hub.handleRead(CHAT, { readerId: "u1", messageId: "7" });
  await env.client.until((frame) => frame.type === "read");
  assert.deepEqual(env.client.frames.filter((frame) => frame.type === "read"), [{ type: "read", chatId: CHAT, positions: [{ readerId: "u1", messageId: "7" }] }]);
});

test("live read broadcasts only advance each member's numeric position, including zero and large ids", async (t) => {
  const env = await signedIn(t);
  const positions = [
    { readerId: "u1", messageId: "0" },
    { readerId: "u1", messageId: "00" },
    { readerId: "u1", messageId: "9007199254740992" },
    { readerId: "u1", messageId: "9007199254740993" },
    { readerId: "u1", messageId: "09007199254740993" },
    { readerId: "u1", messageId: "9007199254740992" },
    { readerId: "u2", messageId: "0" },
    { readerId: "u2", messageId: "0" },
  ];
  for (const position of positions) env.hub.handleRead(CHAT, position);
  env.request({ type: "ping" });
  await env.client.until((frame) => frame.type === "pong");
  assert.deepEqual(env.client.frames.filter((frame) => frame.type === "read").flatMap((frame) => frame.positions), [
    { readerId: "u1", messageId: "0" },
    { readerId: "u1", messageId: "9007199254740992" },
    { readerId: "u1", messageId: "9007199254740993" },
    { readerId: "u2", messageId: "0" },
  ]);
});

test("a message taken back is replaced for every page, its media stops being served from cache, and a reload shows only the placeholder", async (t) => {
  const env = await signedIn(t);
  let fetches = 0;
  const fetchMedia = env.provider.fetchMessageMedia.bind(env.provider);
  env.provider.fetchMessageMedia = (id) => { fetches += 1; return fetchMedia(id); };
  env.hub.handleMessage({ messageId: "501", channelId: CHAT, channelKind: "group", senderId: "u1", senderName: "小明", contentType: "VIDEO", mediaId: "msg-501", createdAt: 1 }, "new");
  const media = (cookie) => fetch(`http://127.0.0.1:${env.port}/media/msg-501`, { headers: { Cookie: cookie } });
  await (await media(env.cookie)).arrayBuffer();
  await (await media(env.cookie)).arrayBuffer();
  assert.equal(fetches, 1, "cached before");
  env.hub.handleUnsend("u-not-the-chat", "501");
  assert.deepEqual(await env.client.until((frame) => frame.type === "message:unsend"), { type: "message:unsend", chatId: CHAT, messageId: "501" });
  await (await media(env.cookie)).arrayBuffer();
  assert.equal(fetches, 2, "the cached bytes were dropped");
  env.hub.handleUnsend(CHAT, "501");
  env.hub.handleUnsend(CHAT, "999");
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(env.client.frames.filter((frame) => frame.type === "message:unsend").length, 1, "repeats and unknown ids are silent");

  const late = connect(env.port, { Origin: `http://127.0.0.1:${env.port}`, Cookie: env.cookie });
  t.after(() => late.socket.close());
  const snapshot = await late.until((frame) => frame.type === "messages");
  assert.deepEqual(snapshot.messages[0], { messageId: "501", channelId: CHAT, channelKind: "group", senderId: "u1", senderName: "小明", contentType: "VIDEO", createdAt: 1, unsent: true });
});

test("a received file is only ever a no-store download under its own name, and stops being served once taken back", async (t) => {
  const env = await signedIn(t);
  env.hub.handleMessage({ messageId: "601", channelId: CHAT, channelKind: "group", senderId: "u1", senderName: "小明", contentType: "FILE", card: { kind: "file", name: "a.html", fileId: "file-601" }, createdAt: 1 }, "new");
  const response = await fetch(`http://127.0.0.1:${env.port}/media/file-601`, { headers: { Cookie: env.cookie } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "application/octet-stream");
  assert.equal(response.headers.get("content-disposition"), "attachment; filename=\"download\"; filename*=UTF-8''%E5%A0%B1%E5%91%8A%20%28601%29%27s.html");
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  await response.arrayBuffer();
  assert.equal((await fetch(`http://127.0.0.1:${env.port}/media/file-601`)).status, 404, "no cookie, no file");
  env.hub.handleUnsend(CHAT, "601");
  await env.client.until((frame) => frame.type === "message:unsend");
  await (await fetch(`http://127.0.0.1:${env.port}/media/file-601`, { headers: { Cookie: env.cookie } })).arrayBuffer();
  assert.equal(env.provider.fileFetches, 2, "the cached file was dropped, so the adapter decides again");
});

test("the page can take back the account's own message only; LINE failures stay generic", async (t) => {
  const env = await signedIn(t);
  const mine = { messageId: "601", channelId: CHAT, channelKind: "group", senderId: "u-me", senderName: "測試帳號", text: "打錯了", contentType: "NONE", createdAt: 1 };
  env.hub.handleMessage(mine, "new");
  env.hub.handleMessage({ ...mine, messageId: "602", senderId: "u1", senderName: "小明", text: "別人的" }, "new");
  env.request({ type: "message:unsend", requestId: "x1", chatId: CHAT, messageId: "602" });
  env.request({ type: "message:unsend", requestId: "x3", chatId: CHAT, messageId: "../601" });
  for (const requestId of ["x1", "x3"]) assert.equal((await env.client.until((frame) => frame.requestId === requestId)).code, "INVALID_REQUEST", requestId);
  assert.equal(env.provider.calls.some(([kind]) => kind === "unsend"), false, "nothing that is not ours reaches LINE");

  env.provider.unsendError = new Error("LINE said no: token=secret");
  env.request({ type: "message:unsend", requestId: "x4", chatId: CHAT, messageId: "601" });
  const failure = await env.client.until((frame) => frame.requestId === "x4");
  assert.equal(failure.code, "UNSEND_FAILED");
  assert.ok(!JSON.stringify(failure).includes("secret"));
  assert.equal(env.store.get("601", CHAT).text, "打錯了", "a refused take-back changes nothing");

  env.provider.unsendError = undefined;
  env.request({ type: "message:unsend", requestId: "x5", chatId: CHAT, messageId: "601" });
  assert.deepEqual(await env.client.until((frame) => frame.type === "message:unsend"), { type: "message:unsend", chatId: CHAT, messageId: "601" });
  assert.deepEqual(env.provider.calls.filter(([kind]) => kind === "unsend"), [["unsend", { channelId: CHAT, kind: "group" }, "601"], ["unsend", { channelId: CHAT, kind: "group" }, "601"]]);
  env.request({ type: "message:unsend", requestId: "x6", chatId: CHAT, messageId: "601" });
  assert.equal((await env.client.until((frame) => frame.requestId === "x6")).code, "INVALID_REQUEST", "already taken back");
});

test("reactions: only shown, real messages; a change (or taking it back) reaches every page; LINE failures stay generic", async (t) => {
  const env = await signedIn(t);
  const theirs = { messageId: "701", channelId: CHAT, channelKind: "group", senderId: "u1", senderName: "小明", text: "好消息", contentType: "NONE", createdAt: 1, reactions: { counts: { LOVE: 2 } } };
  env.hub.handleMessage(theirs, "new");
  env.hub.handleMessage({ ...theirs, messageId: "702", contentType: "CHATEVENT", text: "小明 加入群組", reactions: undefined }, "new");
  env.request({ type: "message:react", requestId: "r1", chatId: CHAT, messageId: "999", reaction: "NICE" });
  env.request({ type: "message:react", requestId: "r2", chatId: CHAT, messageId: "702", reaction: "NICE" });
  env.request({ type: "message:react", requestId: "r3", chatId: CHAT, messageId: "701", reaction: "ANGRY" });
  env.request({ type: "message:react", requestId: "r4", chatId: CHAT, messageId: "701" });
  for (const requestId of ["r1", "r2", "r3", "r4"]) assert.equal((await env.client.until((frame) => frame.requestId === requestId)).code, "INVALID_REQUEST", requestId);
  assert.equal(env.provider.calls.some(([kind]) => kind === "react"), false);

  env.provider.reactError = new Error("LINE said no: token=secret");
  env.request({ type: "message:react", requestId: "r5", chatId: CHAT, messageId: "701", reaction: "LOVE" });
  const failure = await env.client.until((frame) => frame.requestId === "r5");
  assert.equal(failure.code, "REACT_FAILED");
  assert.ok(!JSON.stringify(failure).includes("secret"));
  assert.deepEqual(env.store.get("701", CHAT).reactions, { counts: { LOVE: 2 } }, "a refused reaction changes nothing");

  env.provider.reactError = undefined;
  // Reactions share the per-connection send budget (5 per second), and five were just spent.
  await new Promise((resolve) => setTimeout(resolve, 1100));
  const other = connect(env.port, { Origin: `http://127.0.0.1:${env.port}`, Cookie: env.cookie });
  t.after(() => other.socket.close());
  await other.until((frame) => frame.type === "messages");
  env.request({ type: "message:react", requestId: "r6", chatId: CHAT, messageId: "701", reaction: "LOVE" });
  const expected = { type: "message:reactions", chatId: CHAT, messageId: "701", reactions: { counts: { LOVE: 3 }, mine: "LOVE" } };
  assert.deepEqual(await env.client.until((frame) => frame.type === "message:reactions"), expected);
  assert.deepEqual(await other.until((frame) => frame.type === "message:reactions"), expected);
  env.request({ type: "message:react", requestId: "r7", chatId: CHAT, messageId: "701", reaction: "NICE" });
  assert.deepEqual((await env.client.until((frame) => frame.type === "message:reactions" && frame.reactions?.mine === "NICE")).reactions, { counts: { NICE: 1, LOVE: 2 }, mine: "NICE" }, "switching moves this account's count");
  env.request({ type: "message:react", requestId: "r8", chatId: CHAT, messageId: "701", reaction: null });
  assert.deepEqual((await env.client.until((frame) => frame.type === "message:reactions" && !frame.reactions?.mine)).reactions, { counts: { LOVE: 2 } });
  assert.deepEqual(env.provider.calls.filter(([kind]) => kind === "react").map((call) => call[3]), ["LOVE", "LOVE", "NICE", undefined]);
  assert.equal(env.store.get("701", CHAT).editedAt, undefined, "a reaction is not an edit");

  // LINE reports (OpenChat status events) replace the counts; unknown or taken-back messages stay silent.
  env.hub.handleReactions(CHAT, "701", undefined);
  assert.deepEqual(await env.client.until((frame) => frame.type === "message:reactions" && frame.reactions === undefined), { type: "message:reactions", chatId: CHAT, messageId: "701" });
  env.hub.handleUnsend(CHAT, "701");
  env.hub.handleReactions(CHAT, "701", { counts: { FUN: 1 } });
  env.hub.handleReactions(CHAT, "888", { counts: { FUN: 1 } });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(env.client.frames.filter((frame) => frame.type === "message:reactions").length, 4);
  assert.equal(env.store.get("701", CHAT).reactions, undefined);
});

test("in OpenChat the account's own member id is learned from its sends before anything there can be taken back", async (t) => {
  const env = await start(t);
  const SQUARE = `m${"s".repeat(32)}`;
  env.provider.channels = [{ channelId: SQUARE, kind: "square", name: "社群" }];
  await env.login.restore();
  const client = connect(env.port, { Origin: `http://127.0.0.1:${env.port}`, Cookie: env.cookie });
  t.after(() => client.socket.close());
  await client.until((frame) => frame.type === "channels" && frame.channels.some((channel) => channel.channelId === SQUARE));
  const request = (frame) => client.socket.send(JSON.stringify(frame));
  // An earlier message of ours, sent from the phone under the member id LINE gives us in this OpenChat.
  env.hub.handleMessage({ messageId: "701", channelId: SQUARE, channelKind: "square", senderId: "p-me-member", senderName: "我", text: "舊的", contentType: "NONE", createdAt: 1 }, "new");
  request({ type: "message:unsend", requestId: "s1", chatId: SQUARE, messageId: "701" });
  assert.equal((await client.until((frame) => frame.requestId === "s1")).code, "INVALID_REQUEST", "unknown until this server has sent something there");
  env.provider.sendText = async (channel, text) => env.provider.outgoing(channel, { messageId: "702", text, senderId: "p-me-member" });
  request({ type: "message:send", requestId: "s2", chatId: SQUARE, text: "新的" });
  await client.until((frame) => frame.type === "sent" && frame.requestId === "s2");
  request({ type: "message:unsend", requestId: "s3", chatId: SQUARE, messageId: "701" });
  assert.deepEqual(await client.until((frame) => frame.type === "message:unsend"), { type: "message:unsend", chatId: SQUARE, messageId: "701" });
  assert.deepEqual(env.provider.calls.filter(([kind]) => kind === "unsend"), [["unsend", { channelId: SQUARE, kind: "square" }, "701"]]);
});

test("avatars are served through the media route with the same cookie and id checks as stickers", async (t) => {
  const { port, cookie } = await start(t);
  const base = `http://127.0.0.1:${port}/media/`;
  const hash = "0hAbC_def-123456";
  const ok = await fetch(`${base}avatar-p-${hash}`, { headers: { Cookie: cookie } });
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("content-type"), "image/jpeg");
  assert.equal(await ok.text(), `jpeg-profile-${hash}`);
  assert.equal(await (await fetch(`${base}avatar-o-${hash}`, { headers: { Cookie: cookie } })).text(), `jpeg-obs-${hash}`);
  assert.equal((await fetch(`${base}avatar-p-${hash}`)).status, 404, "no cookie");
  for (const bad of ["avatar-x-" + hash, "avatar-p-short", "avatar-p-..%2F..%2Fetc%2Fpasswd0", `avatar-p-${hash}/preview`, "avatar-p-" + "a".repeat(201)]) {
    assert.equal((await fetch(base + bad, { headers: { Cookie: cookie } })).status, 404, bad);
  }
  assert.equal((await fetch(`${base}avatar-p-missing00`, { headers: { Cookie: cookie } })).status, 404);
});

test("received media is served with byte ranges and is never cached by the browser", async (t) => {
  const { port, cookie } = await start(t);
  const url = `http://127.0.0.1:${port}/media/msg-100`;
  const headers = (extra = {}) => ({ headers: { Cookie: cookie, ...extra } });
  const whole = await fetch(url, headers());
  assert.equal(whole.status, 200);
  assert.equal(whole.headers.get("accept-ranges"), "bytes");
  assert.equal(whole.headers.get("cache-control"), "private, no-store");
  assert.equal(whole.headers.get("content-type"), "video/mp4");
  const bytes = Buffer.from(await whole.arrayBuffer());
  assert.match(whole.headers.get("content-security-policy"), /media-src 'self'/);

  const part = await fetch(url, headers({ Range: "bytes=4-11" }));
  assert.equal(part.status, 206);
  assert.equal(part.headers.get("content-range"), `bytes 4-11/${bytes.length}`);
  assert.deepEqual(Buffer.from(await part.arrayBuffer()), bytes.subarray(4, 12));
  const open = await fetch(url, headers({ Range: "bytes=20-" }));
  assert.equal(open.headers.get("content-range"), `bytes 20-${bytes.length - 1}/${bytes.length}`);
  const tail = await fetch(url, headers({ Range: "bytes=-5" }));
  assert.deepEqual(Buffer.from(await tail.arrayBuffer()), bytes.subarray(bytes.length - 5));
  const clamped = await fetch(url, headers({ Range: `bytes=2-${bytes.length + 500}` }));
  assert.equal(clamped.headers.get("content-range"), `bytes 2-${bytes.length - 1}/${bytes.length}`);
  for (const range of [`bytes=${bytes.length}-`, "bytes=9-3", "bytes=-0"]) {
    const refused = await fetch(url, headers({ Range: range }));
    assert.equal(refused.status, 416, range);
    assert.equal(refused.headers.get("content-range"), `bytes */${bytes.length}`);
  }
  for (const range of ["bytes=0-1,5-6", "items=0-3", "bytes=", "bytes=-"]) {
    assert.equal((await fetch(url, headers({ Range: range }))).status, 200, `${range} is ignored, not trusted`);
  }

  assert.equal((await fetch(url)).status, 404, "no cookie");
  assert.equal((await fetch(`${url.replace("msg-100", "msg-404")}`, headers())).status, 404);
  for (const bad of ["msg-", "msg-12a", "msg-1234567890123456789012345", "msg-100-p"]) {
    assert.equal((await fetch(`http://127.0.0.1:${port}/media/${bad}`, headers())).status, 404, bad);
  }
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 60));
const readCalls = (env) => env.provider.calls.filter(([kind]) => kind === "read");

test("read positions seen live are replayed on the next open, merged with LINE's snapshot at the highest id", async (t) => {
  const env = await signedIn(t);
  env.hub.handleRead(CHAT, { readerId: "u1", messageId: "50" });
  env.hub.handleRead(CHAT, { readerId: "u1", messageId: "40" });
  env.hub.handleRead(CHAT, { readerId: "u2", messageId: "10" });
  env.provider.readPositions = [{ readerId: "u2", messageId: "30" }, { readerId: "u3", messageId: "5" }];
  env.request({ type: "history:fetch", requestId: "r1", chatId: CHAT });
  const snapshot = await env.client.until((frame) => frame.type === "read" && frame.positions.length === 3);
  const byReader = Object.fromEntries(snapshot.positions.map((position) => [position.readerId, position.messageId]));
  assert.deepEqual(byReader, { u1: "50", u2: "30", u3: "5" });

  // With LINE offering nothing (1:1 chats), what was seen live still comes back after a reload.
  env.provider.readPositions = [];
  env.request({ type: "history:fetch", requestId: "r2", chatId: CHAT });
  await env.client.until(() => env.client.frames.filter((frame) => frame.type === "read" && frame.positions.length === 3).length === 2);
});

test("an open chat is reported read once per position, only for messages the server has shown", async (t) => {
  const env = await signedIn(t);
  env.provider.history = { messages: [older("1001", 10), older("1002", 20), older("1003", 30)], hasMore: false };
  env.request({ type: "history:fetch", requestId: "r1", chatId: CHAT });
  await env.client.until((frame) => frame.type === "history");

  env.request({ type: "chat:read", chatId: CHAT, messageId: "1002" });
  await settle();
  assert.deepEqual(readCalls(env), [["read", { channelId: CHAT, kind: "group" }, "1002"]]);
  for (const messageId of ["1002", "1001"]) env.request({ type: "chat:read", chatId: CHAT, messageId });
  await settle();
  assert.equal(readCalls(env).length, 1, "the same or an older position is not sent again");

  const refused = [
    { chatId: CHAT, messageId: "9999" }, { chatId: `c${"b".repeat(32)}`, messageId: "1003" },
    { chatId: CHAT, messageId: "12ab" }, { chatId: "../x", messageId: "1003" }, { chatId: CHAT },
  ];
  for (const frame of refused) env.request({ type: "chat:read", ...frame });
  await settle();
  assert.equal(readCalls(env).length, 1, "unknown messages, chats and malformed frames never reach LINE");
  assert.ok(!env.client.frames.some((frame) => frame.type === "error"), "the browser is not told about refused read reports");
  // The per-connection limiter (10/s, shared with history) has seen a burst above; let its window pass.
  await new Promise((resolve) => setTimeout(resolve, 1100));
  env.provider.markError = new Error("token=secret-token");
  env.request({ type: "chat:read", chatId: CHAT, messageId: "1003" });
  await settle();
  env.provider.markError = undefined;
  env.request({ type: "chat:read", chatId: CHAT, messageId: "1003" });
  await settle();
  assert.deepEqual(readCalls(env).map(([, , id]) => id), ["1002", "1003", "1003"], "a failed report is retried, not remembered");
  assert.ok(!env.client.frames.some((frame) => frame.type === "error"));
});

test("read reports are not sent to LINE when receipts are switched off", async (t) => {
  const env = await signedIn(t, { readReceipts: false });
  env.provider.history = { messages: [older("1001", 10)], hasMore: false };
  env.request({ type: "history:fetch", requestId: "r1", chatId: CHAT });
  await env.client.until((frame) => frame.type === "history");
  env.request({ type: "chat:read", chatId: CHAT, messageId: "1001" });
  await settle();
  assert.equal(readCalls(env).length, 0);
});

test("owned sticker packages are listed on request, with generic errors and validated request ids", async (t) => {
  const env = await signedIn(t);
  env.provider.stickerPackages = [{ packageId: 11537, name: "測試貼圖", stickerIds: [1, 2, 3], animated: true }];
  env.request({ type: "stickers:list", requestId: "s1" });
  const listed = await env.client.until((frame) => frame.type === "stickers" && frame.requestId === "s1");
  assert.deepEqual(listed.packages, env.provider.stickerPackages);

  env.provider.stickersError = new Error("LINE said no: token=secret-token");
  env.request({ type: "stickers:list", requestId: "s2" });
  const failure = await env.client.until((frame) => frame.requestId === "s2");
  assert.equal(failure.code, "STICKERS_FAILED");
  assert.ok(!JSON.stringify(failure).includes("secret"));

  env.request({ type: "stickers:list", requestId: "bad id!" });
  env.request({ type: "stickers:list" });
  await env.client.until(() => env.client.frames.filter((frame) => frame.code === "INVALID_REQUEST").length === 2);

  const base = `http://127.0.0.1:${env.port}/media/`;
  const icon = await fetch(`${base}stickerpack-11537`, { headers: { Cookie: env.cookie } });
  assert.equal(icon.status, 200);
  assert.equal(await icon.text(), "icon-11537");
  assert.equal((await fetch(`${base}stickerpack-404`, { headers: { Cookie: env.cookie } })).status, 404);
  assert.equal((await fetch(`${base}stickerpack-11537`)).status, 404, "no cookie");
  assert.equal((await fetch(`${base}stickerpack-1x`, { headers: { Cookie: env.cookie } })).status, 404);
});

test("an image sent together with text appears first, then the text, in the chat", async (t) => {
  const env = await signedIn(t);
  const { mediaId } = await (await upload(env, PNG)).json();
  env.request({ type: "message:send", requestId: "c1", chatId: CHAT, mediaId });
  await env.client.until((frame) => frame.type === "sent" && frame.requestId === "c1");
  env.request({ type: "message:send", requestId: "c2", chatId: CHAT, text: "附帶的文字" });
  await env.client.until((frame) => frame.type === "sent" && frame.requestId === "c2");
  const shown = env.client.frames.filter((frame) => frame.type === "message").map((frame) => frame.message.contentType);
  assert.deepEqual(shown, ["IMAGE", "NONE"]);
});

test("mentions and replies reach LINE only for people and messages this chat has shown", async (t) => {
  const env = await signedIn(t);
  const speaker = `u${"d".repeat(32)}`;
  env.provider.history = { messages: [{ ...older("1001", 10), senderId: speaker }], hasMore: false };
  env.request({ type: "history:fetch", requestId: "h1", chatId: CHAT });
  await env.client.until((frame) => frame.type === "history");

  env.request({ type: "message:send", requestId: "m1", chatId: CHAT, text: "@小明 好", mentions: [{ userId: speaker, start: 0, end: 3 }], replyTo: "1001" });
  await env.client.until((frame) => frame.type === "sent" && frame.requestId === "m1");
  assert.deepEqual(env.provider.textOptions.at(-1), { mentions: [{ userId: speaker, start: 0, end: 3 }], replyTo: "1001" });
  const echoed = env.client.frames.find((frame) => frame.type === "message" && frame.message.text === "@小明 好");
  assert.equal(echoed.message.replyTo, "1001");

  const before = env.provider.textOptions.length;
  const refused = [
    { text: "@路人 好", mentions: [{ userId: `u${"e".repeat(32)}`, start: 0, end: 3 }] },
    { text: "回覆", replyTo: "424242" },
  ];
  for (const [index, extra] of refused.entries()) {
    env.request({ type: "message:send", requestId: `x${index}`, chatId: CHAT, ...extra });
    assert.equal((await env.client.until((frame) => frame.requestId === `x${index}`)).code, "INVALID_REQUEST");
  }
  assert.equal(env.provider.textOptions.length, before, "nothing was sent to LINE");

  const friend = `u${"f".repeat(32)}`;
  env.provider.channels.push({ channelId: friend, kind: "user", name: "好友" });
  env.request({ type: "channels:refresh" });
  await env.client.until((frame) => frame.type === "channels" && frame.channels.some((channel) => channel.channelId === friend));
  env.request({ type: "message:send", requestId: "dm", chatId: friend, text: "@誰 好", mentions: [{ userId: speaker, start: 0, end: 2 }] });
  assert.equal((await env.client.until((frame) => frame.requestId === "dm")).code, "INVALID_REQUEST", "1:1 chats have nobody to tag");
});

test("the enlarged avatar asks for the original, the list avatar for the preview", async (t) => {
  const { port, cookie } = await start(t);
  const base = `http://127.0.0.1:${port}/media/`;
  const hash = "0hAbC_def-123456";
  const small = await (await fetch(`${base}avatar-p-${hash}`, { headers: { Cookie: cookie } })).text();
  const full = await (await fetch(`${base}avatarfull-p-${hash}`, { headers: { Cookie: cookie } })).text();
  assert.equal(small, `jpeg-profile-${hash}`);
  assert.equal(full, `jpeg-profile-${hash}-full`);
  assert.equal((await fetch(`${base}avatarfull-x-${hash}`, { headers: { Cookie: cookie } })).status, 404);
  assert.equal((await fetch(`${base}avatarfull-p-${hash}`)).status, 404, "no cookie");
});

test("connect-time snapshots are a separate frame from live messages, and a reported read clears LINE's badge", async (t) => {
  const { port, cookie, login, hub, provider, store } = await start(t);
  provider.channels = [{ channelId: CHAT, kind: "group", name: "測試群組", unreadCount: 4 }];
  await login.restore();
  hub.handleMessage({ messageId: "10", channelId: CHAT, channelKind: "group", senderId: "u1", senderName: "小明", text: "舊的", contentType: "NONE", createdAt: 1 }, "new");
  const client = connect(port, { Origin: `http://127.0.0.1:${port}`, Cookie: cookie });
  t.after(() => client.socket.close());
  await client.opened;
  const listed = await client.until((frame) => frame.type === "channels" && frame.channels.some((channel) => channel.channelId === CHAT));
  assert.equal(listed.channels.find((channel) => channel.channelId === CHAT).unreadCount, 4);
  assert.deepEqual((await client.until((frame) => frame.type === "messages")).messages.map((message) => message.messageId), ["10"]);
  hub.handleMessage({ messageId: "11", channelId: CHAT, channelKind: "group", senderId: "u1", senderName: "小明", text: "新的", contentType: "NONE", createdAt: 2 }, "new");
  await client.until((frame) => frame.type === "message" && frame.message.messageId === "11");
  client.socket.send(JSON.stringify({ type: "chat:read", chatId: CHAT, messageId: "11" }));
  for (let attempt = 0; attempt < 50 && store.channelOf(CHAT).unreadCount; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(store.channelOf(CHAT).unreadCount, undefined);
});

test("each live message, edit, take-back and read updates that chat's list entry for pages; bots see none of it", async (t) => {
  const { port, cookie, login, hub, provider, apiTokens } = await start(t, { api: { enabled: true, chats: [CHAT] } });
  provider.channels = [{ channelId: CHAT, kind: "group", name: "測試群組", unreadCount: 4 }, { channelId: "c1", kind: "group", name: "另一個" }];
  await login.restore();
  const token = await apiTokens.create();
  const client = connect(port, { Origin: `http://127.0.0.1:${port}`, Cookie: cookie });
  const bot = connect(port, { Authorization: `Bearer ${token}` }, "/api/ws");
  t.after(() => { client.socket.close(); bot.socket.close(); });
  await client.opened;
  await bot.opened;
  await client.until((frame) => frame.type === "channels" && frame.channels.some((channel) => channel.channelId === CHAT));
  const message = { messageId: "21", channelId: CHAT, channelKind: "group", senderId: "u1", senderName: "小明", text: "第一版", contentType: "NONE", createdAt: 1000 };
  hub.handleMessage(message, "new");
  const first = await client.until((frame) => frame.type === "channel");
  assert.equal(client.frames.indexOf(first) > client.frames.findIndex((frame) => frame.type === "message"), true, "the message itself comes first");
  assert.deepEqual([first.channel.channelId, first.channel.lastMessageAt, first.channel.lastMessage.text, first.channel.unreadCount], [CHAT, 1000, "第一版", 4]);
  hub.handleMessage({ ...message, text: "第二版" }, "edit");
  await client.until((frame) => frame.type === "channel" && frame.channel.lastMessage.text === "第二版");
  hub.handleUnsend(CHAT, "21");
  const taken = await client.until((frame) => frame.type === "channel" && frame.channel.lastMessage.unsent === true);
  assert.equal(taken.channel.lastMessage.text, undefined);
  hub.handleMessage({ ...message, messageId: "22", text: "再一則", createdAt: 1001 }, "new");
  await client.until((frame) => frame.type === "message" && frame.message.messageId === "22");
  client.socket.send(JSON.stringify({ type: "chat:read", chatId: CHAT, messageId: "22" }));
  const read = await client.until((frame) => frame.type === "channel" && frame.channel.lastMessage.messageId === "22" && frame.channel.unreadCount === undefined);
  assert.equal(read.channel.lastMessageAt, 1001);
  hub.handleMessage(message, "new");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(client.frames.filter((frame) => frame.type === "channel").length, 5, "new, edit, take-back, new, read; an identical duplicate adds nothing");
  assert.equal(bot.frames.some((frame) => frame.type === "channel"), false);
  assert.equal(bot.frames.filter((frame) => frame.type === "message").length, 2);
});

test("a chat read on the phone loses its badge on every page; unknown chats are ignored", async (t) => {
  const { port, cookie, login, hub, provider, store } = await start(t);
  provider.channels = [{ channelId: CHAT, kind: "group", name: "測試群組", unreadCount: 4 }];
  await login.restore();
  const client = connect(port, { Origin: `http://127.0.0.1:${port}`, Cookie: cookie });
  t.after(() => client.socket.close());
  await client.opened;
  await client.until((frame) => frame.type === "channels" && frame.channels.some((channel) => channel.channelId === CHAT));
  hub.handleChecked(`c${"f".repeat(32)}`);
  hub.handleChecked(CHAT);
  const checked = await client.until((frame) => frame.type === "chat:checked");
  assert.equal(checked.chatId, CHAT);
  assert.equal((await client.until((frame) => frame.type === "channel")).channel.unreadCount, undefined);
  assert.equal(store.channelOf(CHAT).unreadCount, undefined);
  assert.equal(client.frames.filter((frame) => frame.type === "chat:checked").length, 1);
});

test("group and profile changes refresh the list once per burst, and at most once per half minute", async (t) => {
  const { login, hub, provider } = await start(t);
  let fetches = 0;
  const fetchChannels = provider.fetchChannels.bind(provider);
  provider.fetchChannels = async () => { fetches += 1; return fetchChannels(); };
  await login.restore();
  const settle = async () => { for (let i = 0; i < 5; i += 1) await Promise.resolve(); };
  await settle();
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const atLogin = fetches;
  for (let i = 0; i < 5; i += 1) hub.handleChatsChanged();
  t.mock.timers.tick(2999);
  await settle();
  assert.equal(fetches, atLogin, "the burst is still settling");
  t.mock.timers.tick(1);
  await settle();
  assert.equal(fetches, atLogin + 1, "one refresh for the whole burst");
  hub.handleChatsChanged();
  t.mock.timers.tick(10_000);
  await settle();
  assert.equal(fetches, atLogin + 1, "not again so soon");
  t.mock.timers.tick(20_000);
  await settle();
  assert.equal(fetches, atLogin + 2, "the next change is picked up once the gap has passed");
});

test("list-change refreshes reuse OpenChat counts, page refreshes and login ask LINE afresh, and a fresh request follows a reusing one", async (t) => {
  const env = await start(t);
  const modes = [];
  const gate = { pending: undefined };
  env.provider.fetchChannels = async (options) => {
    modes.push(options?.reuseSquareSummaries === true ? "reuse" : "fresh");
    if (gate.pending) await gate.pending.promise;
    return env.provider.channels;
  };
  await env.login.restore();
  await settle();
  assert.deepEqual(modes, ["fresh"], "login lists everything");
  const page = connect(env.port, { Origin: `http://127.0.0.1:${env.port}`, Cookie: env.cookie });
  t.after(() => page.socket.close());
  await page.opened;
  await page.until((frame) => frame.type === "channels");
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  env.hub.handleChatsChanged();
  t.mock.timers.tick(3000);
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
  assert.deepEqual(modes, ["fresh", "reuse"], "a talk-side change does not re-ask every OpenChat chat");
  t.mock.timers.reset();
  // A reusing refresh is in flight; the page asks for a fresh one: it must not be served the reusing result.
  gate.pending = Promise.withResolvers();
  env.hub.handleMessage({ messageId: "77", channelId: `c${"7".repeat(32)}`, channelKind: "group", senderId: "u1", senderName: "新", text: "新群", contentType: "NONE", createdAt: 7 }, "new");
  await new Promise((resolve) => setTimeout(resolve, 1100));
  assert.equal(modes.at(-1), "reuse", "an unknown chat's message triggers a reusing refresh");
  page.socket.send(JSON.stringify({ type: "channels:refresh" }));
  page.socket.send(JSON.stringify({ type: "channels:refresh" }));
  await settle();
  assert.equal(modes.filter((mode) => mode === "fresh").length, 1, "the fresh request waits for the running one");
  gate.pending.resolve();
  gate.pending = undefined;
  await settle();
  assert.deepEqual(modes.slice(-2), ["reuse", "fresh"], "then runs once");
});

test("an OpenChat status event updates that chat's counts on every page without a LINE request", async (t) => {
  const env = await signedIn(t);
  env.store.setChannels([{ channelId: SQUARE, kind: "square", name: "社群", memberCount: 10 }, { channelId: CHAT, kind: "group", name: "群" }]);
  const fetches = env.provider.calls.length;
  env.hub.handleSquareStatus(SQUARE, { unreadCount: 3, memberCount: 11 });
  const frame = await env.client.until((f) => f.type === "channel" && f.channel.channelId === SQUARE);
  assert.deepEqual(frame.channel, { channelId: SQUARE, kind: "square", name: "社群", memberCount: 11, unreadCount: 3 });
  env.hub.handleSquareStatus(SQUARE, { unreadCount: 0 });
  const cleared = await env.client.until((f) => f.type === "channel" && f.channel.channelId === SQUARE && f.channel.unreadCount === undefined);
  assert.equal(cleared.channel.memberCount, 11, "a count-only event keeps the member count");
  const before = env.client.frames.length;
  env.hub.handleSquareStatus(SQUARE, { unreadCount: 0 });
  env.hub.handleSquareStatus(CHAT, { unreadCount: 5 });
  env.hub.handleSquareStatus(`m${"n".repeat(32)}`, { unreadCount: 5 });
  env.client.socket.send(JSON.stringify({ type: "ping" }));
  await env.client.until((f) => f.type === "pong");
  assert.equal(env.client.frames.slice(before).filter((f) => f.type === "channel").length, 0, "unchanged, non-OpenChat and unknown chats send nothing");
  assert.equal(env.provider.calls.length, fetches);
});

test("a newer release is announced to every client, including ones that connect later and are not signed in", async (t) => {
  const { port, cookie, hub } = await start(t, { restore: false });
  const headers = { Origin: `http://127.0.0.1:${port}`, Cookie: cookie };
  const early = connect(port, headers);
  t.after(() => early.socket.close());
  await early.opened;
  await early.until((frame) => frame.type === "auth:state");
  assert.equal(early.frames.some((frame) => frame.type === "update:available"), false, "nothing to announce yet");

  hub.setUpdate({ version: "0.2.0", current: "0.1.0", url: "https://github.com/JS-PACKAGE/LINE.js/releases/tag/v0.2.0", body: "never forwarded" });
  const live = await early.until((frame) => frame.type === "update:available");
  assert.deepEqual(live, { type: "update:available", version: "0.2.0", current: "0.1.0", url: "https://github.com/JS-PACKAGE/LINE.js/releases/tag/v0.2.0" });

  const late = connect(port, headers);
  t.after(() => late.socket.close());
  await late.opened;
  const replayed = await late.until((frame) => frame.type === "update:available");
  assert.equal(replayed.version, "0.2.0");
  assert.deepEqual(late.frames.slice(0, 2).map((frame) => frame.type), ["hello", "update:available"], "right after hello, before any account state");
  assert.equal(late.frames.some((frame) => frame.type === "auth:qr" || frame.type === "auth:pin"), false);
});

// ---- Bot API (/api/ws) ----

const OTHER = `c${"b".repeat(32)}`;

async function botEnv(t, options = {}) {
  const env = await start(t, { api: { enabled: true, chats: [CHAT], ...options } });
  await env.login.restore();
  const page = connect(env.port, { Origin: `http://127.0.0.1:${env.port}`, Cookie: env.cookie });
  t.after(() => page.socket.close());
  await page.opened;
  await page.until((frame) => frame.type === "api:state");
  page.socket.send(JSON.stringify({ type: "api:token:create" }));
  const { token } = await page.until((frame) => frame.type === "api:token");
  const bot = () => connect(env.port, { Authorization: `Bearer ${token}` }, "/api/ws");
  const open = async () => {
    const client = bot();
    t.after(() => client.socket.close());
    await client.opened;
    await client.until((frame) => frame.type === "channels");
    return client;
  };
  return { ...env, page, token, bot, open };
}

test("the bot endpoint stays closed unless the config enables it", async (t) => {
  const env = await start(t);
  await env.login.restore();
  await assert.rejects(connect(env.port, { Authorization: `Bearer linejs_${"A".repeat(43)}` }, "/api/ws").opened, (error) => error.status === 403);
  const page = connect(env.port, { Origin: `http://127.0.0.1:${env.port}`, Cookie: env.cookie });
  t.after(() => page.socket.close());
  await page.opened;
  assert.deepEqual(await page.until((frame) => frame.type === "api:state"), { type: "api:state", enabled: false, chats: [], hasToken: false });
  page.socket.send(JSON.stringify({ type: "api:token:create", requestId: "k1" }));
  const refused = await page.until((frame) => frame.type === "error");
  assert.equal(refused.code, "API_UNAVAILABLE");
  assert.equal(page.frames.some((frame) => frame.type === "api:token"), false);
});

test("a created token is written in clear to config.yaml, keeping the rest of the file, and survives a restart", async (t) => {
  const env = await start(t, { api: { enabled: true, chats: [CHAT] } });
  const path = join(env.root, "config.yaml");
  await writeFile(path, `# 我的設定\nserver:\n  port: 1 # 埠\napi:\n  enabled: true\n  token: old-token-0123456789\n`, { mode: 0o644 });
  await env.login.restore();
  const page = connect(env.port, { Origin: `http://127.0.0.1:${env.port}`, Cookie: env.cookie });
  t.after(() => page.socket.close());
  await page.opened;
  page.socket.send(JSON.stringify({ type: "api:token:create" }));
  const { token } = await page.until((frame) => frame.type === "api:token");
  assert.match(token, /^linejs_[A-Za-z0-9_-]{43}$/);
  await page.until((frame) => frame.type === "api:state" && frame.hasToken === true);
  assert.equal(await readFile(path, "utf8"), `# 我的設定\nserver:\n  port: 1 # 埠\napi:\n  enabled: true\n  token: ${token}\n`);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  // A later page connection learns that a token exists, never what it is.
  const later = connect(env.port, { Origin: `http://127.0.0.1:${env.port}`, Cookie: env.cookie });
  t.after(() => later.socket.close());
  await later.opened;
  await later.until((frame) => frame.type === "api:state" && frame.hasToken === true);
  assert.equal(JSON.stringify(later.frames).includes(token), false);
  // A restart reads it back from the file.
  const reloaded = new ApiTokenStore(path, token);
  assert.equal(reloaded.verify(token), true);
  assert.equal(reloaded.verify("old-token-0123456789"), false);
});

test("a hand-written token from config.yaml authenticates bots", async (t) => {
  const handWritten = "my-own-bot-secret-42";
  const env = await start(t, { api: { enabled: true, chats: [CHAT], token: handWritten } });
  await env.login.restore();
  await assert.rejects(connect(env.port, { Authorization: "Bearer my-own-bot-secret-43" }, "/api/ws").opened, (error) => error.status === 403);
  const bot = connect(env.port, { Authorization: `Bearer ${handWritten}` }, "/api/ws");
  t.after(() => bot.socket.close());
  await bot.opened;
  await bot.until((frame) => frame.type === "channels");
});

test("only a connection with no Origin and the exact token gets through /api/ws", async (t) => {
  const env = await botEnv(t);
  const wrong = `linejs_${"A".repeat(43)}`;
  for (const headers of [
    {},
    { Authorization: `Bearer ${wrong}` },
    { Authorization: env.token },
    { Authorization: `Basic ${env.token}` },
    { Authorization: `Bearer ${env.token}x` },
    { Authorization: `Bearer ${env.token}`, Origin: `http://127.0.0.1:${env.port}` },
    { Authorization: `Bearer ${env.token}`, Origin: "http://evil.example" },
  ]) {
    await assert.rejects(connect(env.port, headers, "/api/ws").opened, (error) => error.status === 403, JSON.stringify(Object.keys(headers)));
  }
  // The page's cookie is no substitute for the token, and the token does not open the page endpoint.
  await assert.rejects(connect(env.port, { Origin: `http://127.0.0.1:${env.port}`, Cookie: env.cookie }, "/api/ws").opened, (error) => error.status === 403);
  await assert.rejects(connect(env.port, { Authorization: `Bearer ${env.token}` }, "/ws").opened, (error) => error.status === 403);
  await env.open();
});

test("a bot sees its sign-in state and only the chats it is allowed, with no replay of old messages", async (t) => {
  const env = await botEnv(t);
  env.hub.handleMessage({ messageId: "9", channelId: CHAT, channelKind: "group", senderId: "u1", senderName: "小明", text: "舊訊息", contentType: "NONE", createdAt: 1 }, "new");
  const bot = await env.open();
  assert.deepEqual(bot.frames.slice(0, 3).map((frame) => frame.type), ["hello", "auth:state", "status"]);
  assert.deepEqual(bot.frames.find((frame) => frame.type === "auth:ready").profile, { userId: "u-me", displayName: "測試帳號" });
  assert.deepEqual(bot.frames.findLast((frame) => frame.type === "channels").channels.map((channel) => channel.channelId), [CHAT]);
  assert.equal(bot.frames.some((frame) => frame.type === "message" || frame.type === "messages" || frame.type === "api:state" || frame.type === "update:available"), false);
  env.hub.handleMessage({ messageId: "10", channelId: "c1", channelKind: "group", senderId: "u1", senderName: "小明", text: "別的群組", contentType: "NONE", createdAt: 2 }, "new");
  env.hub.handleMessage({ messageId: "11", channelId: CHAT, channelKind: "group", senderId: "u1", senderName: "小明", text: "指令", contentType: "NONE", createdAt: 3 }, "new");
  env.hub.handleMessage({ messageId: "11", channelId: CHAT, channelKind: "group", senderId: "u1", senderName: "小明", text: "指令（改）", contentType: "NONE", createdAt: 3 }, "edit");
  assert.equal((await bot.until((frame) => frame.type === "message")).message.text, "指令");
  assert.equal((await bot.until((frame) => frame.type === "message:edit")).message.text, "指令（改）");
  assert.deepEqual(bot.frames.filter((frame) => frame.type === "message").map((frame) => frame.message.messageId), ["11"]);
  env.hub.handleUnsend("c1", "10");
  env.hub.handleUnsend(CHAT, "11");
  assert.deepEqual(await bot.until((frame) => frame.type === "message:unsend"), { type: "message:unsend", chatId: CHAT, messageId: "11" });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(bot.frames.filter((frame) => frame.type === "message:unsend").length, 1, "nothing from chats outside api.chats");
});

test("API-only channel synchronization stays scoped and current after a new chat arrives", async (t) => {
  const SECOND = `c${"b".repeat(32)}`;
  const env = await botEnv(t, { chats: [SECOND, CHAT] });
  env.store.setChannels([
    { channelId: CHAT, kind: "group", name: "B", lastMessageAt: 1 },
    { channelId: SECOND, kind: "group", name: "A", lastMessageAt: 1 },
    { channelId: "c1", kind: "group", name: "private", lastMessageAt: 100 },
  ]);
  const closed = new Promise((resolve) => env.page.socket.once("close", resolve));
  env.page.socket.close();
  await closed;
  const bot = await env.open();
  assert.deepEqual(bot.frames.find((f) => f.type === "channels").channels.map((c) => c.channelId), [SECOND, CHAT]);
  env.hub.handleMessage({ messageId: "100", channelId: CHAT, channelKind: "group", senderId: "u1", senderName: "member", contentType: "NONE", text: "latest", createdAt: 200 }, "new");
  env.hub.handleMessage({ messageId: "101", channelId: "new-private", channelKind: "group", senderId: "u1", senderName: "member", contentType: "NONE", text: "private", createdAt: 300 }, "new");
  const refreshed = await bot.until((f) => f.type === "channels" && f.channels[0]?.lastMessage?.messageId === "100");
  assert.deepEqual(refreshed.channels.map((c) => c.channelId), [CHAT, SECOND]);
  assert.equal(refreshed.channels[0].lastMessage.text, "latest");
});

test("broadcast bursts stay ordered UTF-8 text and preserve bot scope with any recipient group empty", async (t) => {
  for (const mode of ["page", "bot", "mixed"]) await t.test(mode, async (t) => {
    const env = await botEnv(t);
    const pages = mode === "bot" ? [] : [env.page];
    const bots = [];
    if (mode === "mixed") {
      const page = connect(env.port, { Origin: `http://127.0.0.1:${env.port}`, Cookie: env.cookie });
      t.after(() => page.socket.close());
      await page.until((frame) => frame.type === "channels");
      pages.push(page);
    }
    if (mode !== "page") for (let i = 0; i < (mode === "mixed" ? 4 : 1); i++) bots.push(await env.open());
    if (mode === "bot") {
      const closed = new Promise((resolve) => env.page.socket.once("close", resolve));
      env.page.socket.close();
      await closed;
    }
    const clients = [...pages, ...bots];
    const wire = new Map(clients.map((client) => [client, []]));
    for (const client of clients) client.socket.on("message", (data, binary) => {
      wire.get(client).push({ frame: JSON.parse(data.toString()), binary });
    });
    const expected = [];
    for (let i = 0; i < 32; i++) {
      const message = {
        messageId: String(1000 + i), channelId: i % 2 === 0 ? CHAT : "c1", channelKind: "group",
        senderId: "u1", senderName: "測試成員", contentType: "NONE", createdAt: i + 1,
        text: `第 ${i} 則：繁體中文、𠮷、🙂、引號\"、換行\n、NUL\u0000、孤立代理字元\ud800`,
      };
      env.hub.handleMessage(message, "new");
      env.hub.handleMessage(message, "new");
      expected.push({ type: "message", message });
      const edited = { ...message, text: `${message.text}（修改）`, editedAt: 100 };
      env.hub.handleMessage(edited, "edit");
      expected.push({ type: "message:edit", message: edited });
      env.hub.handleUnsend(message.channelId, message.messageId);
      expected.push({ type: "message:unsend", chatId: message.channelId, messageId: message.messageId });
    }
    env.hub.setStatus("listening");
    // A round trip fences all preceding broadcasts without sleeping or timing assertions.
    await Promise.all(clients.map(async (client) => {
      client.socket.send(JSON.stringify({ type: "ping" }));
      await client.until((frame) => frame.type === "pong");
    }));
    for (const client of clients) {
      const received = wire.get(client);
      assert.equal(received.every(({ binary }) => !binary), true, "Buffer optimization must not change text opcodes");
      const frames = received.map(({ frame }) => frame);
      assert.deepEqual(frames.filter((frame) => ["message", "message:edit", "message:unsend"].includes(frame.type)),
        bots.includes(client) ? expected.filter((frame) => (frame.chatId ?? frame.message.channelId) === CHAT) : expected);
      assert.deepEqual(frames.find((frame) => frame.type === "status"), { type: "status", state: "listening" });
      if (bots.includes(client)) assert.equal(frames.some((frame) => frame.type === "channel"), false);
    }
  });
});

test("a bot can send text and read history in an allowed chat only", async (t) => {
  const env = await botEnv(t);
  const bot = await env.open();
  const ask = async (frame, match) => {
    bot.socket.send(JSON.stringify(frame));
    return bot.until((reply) => reply.requestId === frame.requestId && match(reply));
  };
  assert.equal((await ask({ type: "message:send", requestId: "a1", chatId: CHAT, text: "你好" }, (f) => f.type === "sent")).type, "sent");
  assert.deepEqual(env.provider.calls.find((call) => call[0] === "text").slice(1), [{ channelId: CHAT, kind: "group" }, "你好"]);
  // A chat this server knows well, but that the bot was not given.
  env.hub.handleMessage({ messageId: "40", channelId: OTHER, channelKind: "group", senderId: "u1", senderName: "小明", text: "別群", contentType: "NONE", createdAt: 4 }, "new");
  assert.ok(env.store.channelOf(OTHER));
  assert.equal((await ask({ type: "message:send", requestId: "a2", chatId: OTHER, text: "x" }, (f) => f.type === "error")).code, "UNKNOWN_CHAT");
  assert.equal((await ask({ type: "message:send", requestId: "a4", chatId: CHAT, sticker: { packageId: 1, stickerId: 2 } }, (f) => f.type === "error")).code, "INVALID_REQUEST");
  assert.equal(env.provider.calls.filter((call) => call[0] !== "history" && call[0] !== "text").length, 0, "nothing but the one text reached LINE");
  env.provider.history = { messages: [{ messageId: "5", channelId: CHAT, channelKind: "group", senderId: "u1", senderName: "小明", text: "歷史", contentType: "NONE", createdAt: 5 }], hasMore: false };
  const page = await ask({ type: "history:fetch", requestId: "h1", chatId: CHAT }, (f) => f.type === "history");
  assert.equal(page.messages[0].text, "歷史");
  assert.equal((await ask({ type: "history:fetch", requestId: "h2", chatId: OTHER }, (f) => f.type === "error")).code, "UNKNOWN_CHAT");
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(bot.frames.some((frame) => frame.type === "read"), false, "bots get no read receipts");
  assert.equal(env.provider.calls.some((call) => call[0] === "read-range"), false);
});

const PDF = Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n");

function botUpload(env, body, headers = {}) {
  return fetch(`http://127.0.0.1:${env.port}/api/media/upload`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.token}`, "Content-Type": "application/pdf", ...headers },
    body,
  });
}

test("bot uploads require the bot token without Origin and are typed, sized and named by their bytes", async (t) => {
  const env = await botEnv(t);
  const wrong = `linejs_${"A".repeat(43)}`;
  for (const headers of [{ Authorization: "" }, { Authorization: `Bearer ${wrong}` }, { Origin: `http://127.0.0.1:${env.port}` }, { Authorization: "", Cookie: env.cookie, Origin: `http://127.0.0.1:${env.port}` }]) {
    assert.equal((await botUpload(env, PDF, headers)).status, 403, JSON.stringify(Object.keys(headers)));
  }
  assert.equal((await botUpload(env, PDF, { "Content-Type": "application/zip" })).status, 415);
  assert.equal((await botUpload(env, PDF, { "X-File-Name": "%E0%A4%A" })).status, 400, "a malformed name is refused before the body is read");
  const html = await botUpload(env, Buffer.from("<html>\0</html>"), { "Content-Type": "text/plain" });
  assert.deepEqual([html.status, await html.json()], [400, { code: "INVALID_MEDIA" }]);
  const accepted = await botUpload(env, PDF, { "X-File-Name": encodeURIComponent("../報告\u0007.exe") });
  assert.equal(accepted.status, 200);
  assert.match((await accepted.json()).mediaId, /^upload-[a-f0-9]{32}$/);
  // Three counted attempts (the invalid text, the PDF and this text) use up the bots' budget of 3 per minute.
  assert.equal((await botUpload(env, Buffer.from("純文字\n"), { "Content-Type": "text/plain" })).status, 200);
  assert.equal((await botUpload(env, PDF)).status, 429, "bots share one upload budget");
  assert.equal((await upload(env, PNG)).status, 200, "the page keeps its own budget");
});

test("a bot sends its own text, PDF and audio uploads; uploads cannot cross between pages and bots", async (t) => {
  const env = await botEnv(t);
  const bot = await env.open();
  const ask = async (frame) => {
    bot.socket.send(JSON.stringify(frame));
    return bot.until((reply) => reply.requestId === frame.requestId && (reply.type === "sent" || reply.type === "error"));
  };
  assert.ok(bot.frames.find((frame) => frame.type === "hello").capabilities.includes("media:upload"));
  const pdf = (await (await botUpload(env, PDF, { "X-File-Name": encodeURIComponent("../報告\u0007.exe") })).json()).mediaId;
  assert.equal((await ask({ type: "message:send", requestId: "f1", chatId: CHAT, mediaId: pdf })).type, "sent");
  assert.deepEqual(env.provider.mediaSent.at(-1), { mime: "application/pdf", length: PDF.length, filename: ".._報告_.exe.pdf" });
  const text = (await (await botUpload(env, Buffer.from("第一行\r\n"), { "Content-Type": "text/plain", "X-File-Name": "notes.CSV" })).json()).mediaId;
  assert.equal((await ask({ type: "message:send", requestId: "f2", chatId: CHAT, mediaId: text })).type, "sent");
  assert.equal(env.provider.mediaSent.at(-1).filename, "notes.CSV");
  assert.equal((await ask({ type: "message:send", requestId: "f3", chatId: CHAT, mediaId: text })).code, "UPLOAD_EXPIRED", "an upload is sent once");

  const pageUpload = (await (await upload(env, PNG)).json()).mediaId;
  assert.equal((await ask({ type: "message:send", requestId: "f4", chatId: CHAT, mediaId: pageUpload })).code, "UPLOAD_EXPIRED", "a bot cannot send the page's upload");
  const botImage = (await (await botUpload(env, PNG, { "Content-Type": "image/png" })).json()).mediaId;
  env.page.socket.send(JSON.stringify({ type: "message:send", requestId: "f5", chatId: CHAT, mediaId: botImage }));
  assert.equal((await env.page.until((frame) => frame.requestId === "f5")).code, "UPLOAD_EXPIRED", "the page cannot send a bot's upload");
  assert.equal((await ask({ type: "message:send", requestId: "f6", chatId: CHAT, mediaId: botImage })).type, "sent", "the refused page request did not consume it");
});

test("bot audio must state its length, files have their own size limit, and a declared type only picks the budget", async (t) => {
  const env = await botEnv(t);
  const box = (type, body) => Buffer.concat([Buffer.from([0, 0, (8 + body.length) >> 8, (8 + body.length) & 0xff]), Buffer.from(type, "latin1"), body]);
  const header = Buffer.alloc(100);
  header.writeUInt32BE(1000, 12);
  header.writeUInt32BE(2500, 16);
  const m4a = Buffer.concat([box("ftyp", Buffer.from("M4A \0\0\0\0")), box("moov", box("mvhd", header))]);
  const ok = await botUpload(env, m4a, { "Content-Type": "audio/mp4" });
  assert.equal(ok.status, 200);
  const bot = await env.open();
  bot.socket.send(JSON.stringify({ type: "message:send", requestId: "m1", chatId: CHAT, mediaId: (await ok.json()).mediaId }));
  await bot.until((frame) => frame.type === "sent" && frame.requestId === "m1");
  assert.deepEqual(env.provider.mediaSent.at(-1), { mime: "audio/mp4", length: m4a.length });
  const silent = await botUpload(env, box("ftyp", Buffer.from("M4A \0\0\0\0")), { "Content-Type": "audio/mp4" });
  assert.deepEqual([silent.status, await silent.json()], [400, { code: "INVALID_MEDIA" }], "no readable length, no voice message");
  assert.equal((await botUpload(env, Buffer.concat([PDF, Buffer.alloc(4100, 0x20)]), { "Content-Type": "video/mp4" })).status, 413, "a PDF over the file limit is refused even under the video budget");
});

test("a bot can ask for this account's own id at any time, only while signed in", async (t) => {
  const env = await botEnv(t);
  const bot = await env.open();
  bot.socket.send(JSON.stringify({ type: "profile:get", requestId: "p1" }));
  assert.deepEqual(await bot.until((frame) => frame.requestId === "p1"), { type: "profile", requestId: "p1", profile: { userId: "u-me", displayName: "測試帳號" } });
  bot.socket.send(JSON.stringify({ type: "profile:get" }));
  assert.equal((await bot.until((frame) => frame.type === "error")).code, "INVALID_REQUEST");
  await env.login.logout();
  bot.socket.send(JSON.stringify({ type: "profile:get", requestId: "p2" }));
  assert.equal((await bot.until((frame) => frame.requestId === "p2")).code, "INVALID_REQUEST");
});

const SQUARE = `m${"a".repeat(32)}`;

function adminTokenRequests() {
  let sequence = 0;
  return async (client, chatId = CHAT, token) => {
    const requestId = `admin-token-${++sequence}`;
    client.socket.send(JSON.stringify({
      type: token === undefined ? "chat:admin-token:get" : "chat:admin-token:consume",
      requestId, chatId, ...(token === undefined ? {} : { token }),
    }));
    return client.until((frame) => frame.requestId === requestId);
  };
}

test("chat admin tokens are stable per chat, pushed only to bots, and preserve bot capabilities", async (t) => {
  const env = await botEnv(t, { chats: [CHAT, OTHER] });
  env.store.setChannels([
    { channelId: CHAT, kind: "group", name: "第一群" },
    { channelId: OTHER, kind: "group", name: "第二群" },
  ]);
  const bot = await env.open();
  const observer = await env.open();
  const ask = adminTokenRequests();
  const first = await ask(bot);
  assert.equal(first.type, "chat:admin-token");
  assert.match(first.token, /^chatadm_[A-Za-z0-9_-]{43}$/);
  assert.ok(Number.isSafeInteger(first.createdAt) && first.createdAt > 0 && first.createdAt <= Date.now());
  const pushed = (client, chatId, token) => client.until((frame) => frame.type === "chat:admin-token" && frame.requestId === undefined && frame.chatId === chatId && frame.token === token);
  assert.ok(await pushed(bot, CHAT, first.token), "connected plugins learn the token without asking");
  assert.ok(await pushed(observer, CHAT, first.token));
  assert.equal(env.page.frames.some((frame) => frame.type === "chat:admin-token"), false);
  const same = await ask(env.page);
  assert.equal(same.token, first.token);
  assert.equal(same.createdAt, first.createdAt);
  const other = await ask(bot, OTHER);
  assert.notEqual(other.token, first.token);
  assert.equal((await ask(bot)).token, first.token);
  assert.equal((await ask(bot, OTHER)).token, other.token);
  const hello = bot.frames.find((frame) => frame.type === "hello");
  assert.equal(hello.protocol, 2);
  assert.ok(hello.capabilities.includes("chat:admins"));
  assert.ok(hello.capabilities.includes("chat:admin-token"));
  assert.equal(env.provider.calls.length, 0, "tokens do not call LINE");
  assert.equal(env.apiTokens.verify(env.token), true, "the bearer credential is unchanged");
  assert.equal(env.apiTokens.verify(first.token), false, "chat secrets are not API credentials");
});

test("an OpenChat join or profile update reaches every bot allowed that chat, never pages, other chats or a signed-out session", async (t) => {
  const env = await botEnv(t, { chats: [SQUARE] });
  const [first, second] = [await env.open(), await env.open()];
  const capabilities = first.frames.find((frame) => frame.type === "hello").capabilities;
  assert.ok(capabilities.includes("chat:member-joined") && capabilities.includes("chat:member-updated"));
  const member = { userId: `p${"j".repeat(32)}`, displayName: "新朋友", pictureId: "avatar-o-0hAbCdEfGh" };
  const updated = { ...member, displayName: "管理員", role: "coAdmin", changes: ["name"] };
  const outside = `m${"z".repeat(32)}`;
  assert.equal(env.hub.handleMemberJoined(outside, { userId: `p${"k".repeat(32)}`, displayName: "別處" }), "skipped=not-in-api-chats");
  assert.equal(env.hub.handleMemberUpdated(outside, { ...updated, userId: `p${"k".repeat(32)}` }), "skipped=not-in-api-chats");
  assert.equal(env.hub.handleMemberJoined(SQUARE, member), "bots=2");
  assert.equal(env.hub.handleMemberUpdated(SQUARE, updated), "bots=2");
  for (const bot of [first, second]) {
    assert.deepEqual(await bot.until((frame) => frame.type === "chat:member-joined"), { type: "chat:member-joined", chatId: SQUARE, member });
    assert.deepEqual(await bot.until((frame) => frame.type === "chat:member-updated"), { type: "chat:member-updated", chatId: SQUARE, member: updated });
  }
  await env.login.logout();
  assert.equal(env.hub.handleMemberJoined(SQUARE, member), "skipped=not-signed-in");
  assert.equal(env.hub.handleMemberUpdated(SQUARE, updated), "skipped=not-signed-in");
  // A ping round trip orders the check after anything the join could have sent.
  first.socket.send(JSON.stringify({ type: "ping" }));
  await first.until((frame) => frame.type === "pong");
  for (const client of [first, second, env.page]) {
    for (const type of ["chat:member-joined", "chat:member-updated"]) {
      assert.deepEqual(client.frames.filter((frame) => frame.type === type).map((frame) => frame.chatId), client === env.page ? [] : [SQUARE]);
    }
  }
});

test("a new note in an allowed chat reaches connected bots with its full text, or a generic failure with LINE's excerpt", async (t) => {
  const env = await botEnv(t);
  const note = (messageId, extra = {}) => ({
    messageId, channelId: CHAT, channelKind: "group", senderId: "u1", senderName: "小明", contentType: "POSTNOTIFICATION", createdAt: 5,
    card: { kind: "note", postId: `post-${messageId}`, preview: "摘要" }, ...extra,
  });
  env.hub.handleMessage(note("800"), "new");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(env.provider.calls.some(([kind]) => kind === "note"), false, "nobody is listening: LINE is not asked");
  const bot = await env.open();
  assert.ok(bot.frames.find((frame) => frame.type === "hello").capabilities.includes("chat:note-posted"));
  env.hub.handleMessage({ ...note("801"), channelId: "c1" }, "new");
  env.hub.handleMessage(note("802"), "new");
  env.hub.handleMessage(note("802"), "new");
  env.hub.handleMessage({ ...note("802"), editedAt: 9 }, "edit");
  const base = { type: "chat:note-posted", chatId: CHAT, messageId: "802", postId: "post-802", senderId: "u1", senderName: "小明", createdAt: 5, preview: "摘要" };
  assert.deepEqual(await bot.until((frame) => frame.type === "chat:note-posted"), { ...base, text: "全文-802" });
  assert.equal((await bot.until((frame) => frame.type === "message" && frame.message.messageId === "802")).message.card.kind, "note", "the message itself still arrives");
  env.provider.noteError = new Error("upstream said: secret-token");
  env.hub.handleMessage(note("803"), "new");
  const failed = await bot.until((frame) => frame.type === "chat:note-posted" && frame.messageId === "803");
  assert.deepEqual(failed, { ...base, messageId: "803", postId: "post-803", error: "NOTE_FETCH_FAILED" });
  assert.deepEqual(env.provider.calls.filter(([kind]) => kind === "note").map(([, channel, messageId]) => [channel, messageId]), [
    [{ channelId: CHAT, kind: "group" }, "802"], [{ channelId: CHAT, kind: "group" }, "803"],
  ], "one fetch per new note in an allowed chat; repeats, edits and other chats cost nothing");
  bot.socket.send(JSON.stringify({ type: "ping" }));
  await bot.until((frame) => frame.type === "pong");
  assert.equal(env.page.frames.some((frame) => frame.type === "chat:note-posted"), false, "pages only see the message");
  assert.equal(bot.frames.filter((frame) => frame.type === "chat:note-posted").length, 2);
});

const noteMessage = (messageId) => ({
  messageId, channelId: CHAT, channelKind: "group", senderId: "u1", senderName: "小明", contentType: "POSTNOTIFICATION", createdAt: 5,
  card: { kind: "note", postId: `post-${messageId}` },
});

test("past the per-minute cap a note is announced as failed without asking LINE", async (t) => {
  const env = await botEnv(t);
  const bot = await env.open();
  for (let index = 0; index < 21; index += 1) env.hub.handleMessage(noteMessage(String(900 + index)), "new");
  const limited = await bot.until((frame) => frame.type === "chat:note-posted" && frame.messageId === "920");
  assert.equal(limited.error, "NOTE_FETCH_FAILED");
  assert.equal(env.provider.calls.filter(([kind]) => kind === "note").length, 20);
});

test("an OpenChat note found by its status event reaches bots of that chat, without the internal reason", async (t) => {
  const env = await botEnv(t, { chats: [SQUARE] });
  const bot = await env.open();
  env.hub.handleNotePosted(`m${"z".repeat(32)}`, { createdAt: 1, postId: "elsewhere", text: "x" });
  env.hub.handleNotePosted(SQUARE, { createdAt: 5, postId: "p1", text: "全文", senderId: `p${"w".repeat(32)}`, senderName: "作者" });
  env.hub.handleNotePosted(SQUARE, { createdAt: 6, error: "NOTE_FETCH_FAILED", reason: "NOTE_REFUSED code=403" });
  assert.deepEqual(await bot.until((frame) => frame.type === "chat:note-posted" && frame.createdAt === 5),
    { type: "chat:note-posted", chatId: SQUARE, createdAt: 5, postId: "p1", senderId: `p${"w".repeat(32)}`, senderName: "作者", text: "全文" });
  assert.deepEqual(await bot.until((frame) => frame.type === "chat:note-posted" && frame.createdAt === 6),
    { type: "chat:note-posted", chatId: SQUARE, createdAt: 6, error: "NOTE_FETCH_FAILED" });
  await env.login.logout();
  env.hub.handleNotePosted(SQUARE, { createdAt: 7, postId: "p2", text: "登出後" });
  bot.socket.send(JSON.stringify({ type: "ping" }));
  await bot.until((frame) => frame.type === "pong");
  assert.deepEqual(bot.frames.filter((frame) => frame.type === "chat:note-posted").map((frame) => frame.createdAt), [5, 6]);
  assert.equal(env.page.frames.some((frame) => frame.type === "chat:note-posted"), false);
});

test("a note fetched for the previous account is never announced", async (t) => {
  const env = await botEnv(t);
  const bot = await env.open();
  const pending = Promise.withResolvers();
  const started = Promise.withResolvers();
  env.provider.fetchNoteText = () => { started.resolve(); return pending.promise; };
  env.hub.handleMessage(noteMessage("950"), "new");
  await started.promise;
  await env.login.logout();
  pending.resolve("舊帳號的全文");
  bot.socket.send(JSON.stringify({ type: "ping" }));
  await bot.until((frame) => frame.type === "pong");
  assert.equal(bot.frames.some((frame) => frame.type === "chat:note-posted"), false);
});

test("only the bots' allowed OpenChat chats are watched for joins", async (t) => {
  const env = await start(t, { restore: false, api: { enabled: true, chats: [SQUARE, CHAT] } });
  env.provider.channels = [{ channelId: SQUARE, kind: "square", name: "社群" }, { channelId: CHAT, kind: "group", name: "群組" }, { channelId: `m${"z".repeat(32)}`, kind: "square", name: "清單外" }];
  env.provider.restoreResult = true;
  await env.login.restore();
  const deadline = Date.now() + 2000;
  while (env.provider.watchedJoins.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(env.provider.watchedJoins, [SQUARE]);
});

test("chat admin token consumption rotates before acknowledgement and rejects replay and cross-chat use", async (t) => {
  const env = await botEnv(t, { chats: [CHAT, OTHER] });
  env.store.setChannels([
    { channelId: CHAT, kind: "group", name: "第一群" },
    { channelId: OTHER, kind: "group", name: "第二群" },
  ]);
  const bot = await env.open();
  const observer = await env.open();
  const ask = adminTokenRequests();
  const first = await ask(bot);
  const other = await ask(bot, OTHER);
  assert.equal((await ask(bot, OTHER, first.token)).code, "CHAT_ADMIN_TOKEN_INVALID");
  assert.equal((await ask(bot, CHAT, `chatadm_${"A".repeat(43)}`)).code, "CHAT_ADMIN_TOKEN_INVALID");
  const consumed = await ask(bot, CHAT, first.token);
  assert.deepEqual(consumed, { type: "chat:admin-token:consumed", requestId: consumed.requestId, chatId: CHAT });
  assert.deepEqual(await env.page.until((frame) => frame.type === "chat:admin-token:changed"), { type: "chat:admin-token:changed", chatId: CHAT });
  const next = await ask(bot);
  assert.notEqual(next.token, first.token);
  assert.equal((await ask(bot, CHAT, first.token)).code, "CHAT_ADMIN_TOKEN_INVALID");
  assert.equal((await ask(bot, OTHER)).token, other.token);
  // Rotation is announced to every connected plugin; pages only get the secret-free invalidation.
  for (const client of [bot, observer]) {
    await client.until((frame) => frame.type === "chat:admin-token" && frame.requestId === undefined && frame.chatId === CHAT && frame.token === next.token);
  }
  await settle();
  assert.equal(observer.frames.some((frame) => frame.type === "chat:admin-token:consumed" || frame.type === "chat:admin-token:changed"), false);
  assert.equal(bot.frames.some((frame) => frame.type === "chat:admin-token:changed"), false);
  assert.equal(env.page.frames.some((frame) => frame.type === "chat:admin-token"), false);
  assert.equal(observer.frames.some((frame) => frame.type === "chat:admin-token" && frame.chatId === OTHER && frame.token !== other.token), false);
  const errors = bot.frames.filter((frame) => frame.type === "error");
  assert.equal(errors.some((frame) => JSON.stringify(frame).includes(first.token)), false);
});

test("two bots racing to consume one chat token have exactly one winner", async (t) => {
  const env = await botEnv(t);
  const first = await env.open();
  const second = await env.open();
  const ask = adminTokenRequests();
  const { token } = await ask(first);
  const replies = await Promise.all([ask(first, CHAT, token), ask(second, CHAT, token)]);
  assert.equal(replies.filter((frame) => frame.type === "chat:admin-token:consumed").length, 1);
  assert.equal(replies.filter((frame) => frame.code === "CHAT_ADMIN_TOKEN_INVALID").length, 1);
  const replacement = await ask(second);
  assert.notEqual(replacement.token, token);
  assert.equal((await ask(first)).token, replacement.token);
});

test("chat admin tokens enforce scope and input shape; pages cannot consume", async (t) => {
  const env = await botEnv(t);
  env.store.setChannels([
    { channelId: CHAT, kind: "group", name: "允許" },
    { channelId: OTHER, kind: "group", name: "未允許" },
  ]);
  const bot = await env.open();
  const ask = adminTokenRequests();
  assert.equal((await ask(bot, OTHER)).code, "UNKNOWN_CHAT");
  assert.equal((await ask(bot, SQUARE)).code, "UNKNOWN_CHAT");
  assert.equal((await ask(bot, OTHER, `chatadm_${"A".repeat(43)}`)).code, "UNKNOWN_CHAT");
  assert.equal((await ask(env.page, OTHER)).type, "chat:admin-token");
  for (const [index, token] of [null, 1, "", "chatadm_short", `chatadm_${"+".repeat(43)}`].entries()) {
    const requestId = `malformed-token-${index}`;
    bot.socket.send(JSON.stringify({ type: "chat:admin-token:consume", requestId, chatId: CHAT, token }));
    assert.equal((await bot.until((frame) => frame.requestId === requestId)).code, "INVALID_REQUEST");
  }
  bot.socket.send(JSON.stringify({ type: "chat:admin-token:get", requestId: "malformed-chat", chatId: "bad" }));
  assert.equal((await bot.until((frame) => frame.requestId === "malformed-chat")).code, "INVALID_REQUEST");
  const { token } = await ask(env.page);
  env.page.socket.send(JSON.stringify({ type: "chat:admin-token:consume", requestId: "page-consume", chatId: CHAT, token }));
  assert.equal((await env.page.until((frame) => frame.code === "UNKNOWN_TYPE")).code, "UNKNOWN_TYPE");
  assert.equal((await ask(env.page)).token, token, "forbidden redemption leaves the secret usable");
});

test("plugins connected before login receive allowed chats' tokens on login, and an invalidation when a chat leaves", async (t) => {
  const env = await botEnv(t, { chats: [CHAT, OTHER] });
  env.provider.channels = [{ channelId: CHAT, kind: "group", name: "允許" }, { channelId: "c1", kind: "group", name: "未允許" }];
  await env.login.logout();
  const bot = env.bot();
  t.after(() => bot.socket.close());
  await bot.opened;
  await bot.until((frame) => frame.type === "auth:state" && frame.state === "idle");
  assert.equal(bot.frames.some((frame) => frame.type === "chat:admin-token"), false, "nothing to push while signed out");
  await env.login.restore();
  const pushedToken = await bot.until((frame) => frame.type === "chat:admin-token" && frame.chatId === CHAT);
  assert.equal(pushedToken.requestId, undefined);
  assert.equal((await adminTokenRequests()(bot)).token, pushedToken.token);
  assert.equal(bot.frames.some((frame) => frame.type === "chat:admin-token" && frame.chatId !== CHAT), false, "unlisted or unknown chats are never pushed");
  env.provider.channels = [];
  env.page.socket.send(JSON.stringify({ type: "channels:refresh" }));
  assert.deepEqual(await bot.until((frame) => frame.type === "chat:admin-token:changed"), { type: "chat:admin-token:changed", chatId: CHAT });
});

test("pages can retrieve chat tokens with the bot API disabled", async (t) => {
  const env = await start(t);
  await env.login.restore();
  const page = connect(env.port, { Origin: `http://127.0.0.1:${env.port}`, Cookie: env.cookie });
  t.after(() => page.socket.close());
  await page.opened;
  await page.until((frame) => frame.type === "channels");
  assert.equal((await adminTokenRequests()(page)).type, "chat:admin-token");
});

test("chat token get and consume share the per-socket history/profile budget", async (t) => {
  const env = await botEnv(t);
  const bot = await env.open();
  const other = await env.open();
  const ask = adminTokenRequests();
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const { token } = await ask(bot);
  bot.socket.send(JSON.stringify({ type: "history:fetch", requestId: "token-history", chatId: CHAT }));
  for (let i = 0; i < 7; i += 1) bot.socket.send(JSON.stringify({ type: "profile:get", requestId: `token-profile-${i}` }));
  assert.equal((await ask(bot, CHAT, token)).type, "chat:admin-token:consumed");
  assert.equal((await ask(bot)).code, "RATE_LIMITED");
  assert.equal((await ask(bot, CHAT, token)).code, "RATE_LIMITED");
  assert.equal((await ask(other)).type, "chat:admin-token", "other sockets have independent budgets");
  // botEnv used one page slot to create the bearer token.
  for (let i = 0; i < 8; i += 1) env.page.socket.send(JSON.stringify({ type: "profile:get", requestId: `page-token-profile-${i}` }));
  assert.equal((await ask(env.page)).type, "chat:admin-token");
  assert.equal((await ask(env.page)).code, "RATE_LIMITED");
});

test("chat tokens are revoked across logout, account change and removed-chat refresh", async (t) => {
  const env = await botEnv(t);
  const bot = await env.open();
  const ask = adminTokenRequests();
  const first = await ask(bot);
  await env.login.logout();
  assert.equal((await ask(bot)).code, "UNKNOWN_CHAT");
  assert.equal((await ask(bot, CHAT, first.token)).code, "UNKNOWN_CHAT");
  await env.login.restore();
  await settle();
  assert.equal((await ask(bot, CHAT, first.token)).code, "CHAT_ADMIN_TOKEN_INVALID");
  const next = await ask(bot);
  assert.notEqual(next.token, first.token);
  env.provider.getProfile = () => ({ userId: "another-account", displayName: "另一帳號" });
  await env.login.restore();
  await settle();
  assert.equal((await ask(bot, CHAT, next.token)).code, "CHAT_ADMIN_TOKEN_INVALID");
  const third = await ask(bot);
  assert.notEqual(third.token, next.token);
  env.provider.channels = [];
  env.page.socket.send(JSON.stringify({ type: "channels:refresh" }));
  await env.page.until((frame) => frame.type === "channels" && frame.channels.length === 0);
  assert.equal((await ask(bot, CHAT, third.token)).code, "UNKNOWN_CHAT");
  env.provider.channels = [{ channelId: CHAT, kind: "group", name: "重新加入" }];
  env.page.socket.send(JSON.stringify({ type: "channels:refresh" }));
  await settle();
  // A fresh socket avoids making this lifecycle scenario depend on the request limiter.
  const fresh = await env.open();
  assert.equal((await ask(fresh, CHAT, third.token)).code, "CHAT_ADMIN_TOKEN_INVALID");
  assert.notEqual((await ask(fresh)).token, third.token);
});

test("chat token RNG failures preserve the current token and never leak secrets", async (t) => {
  const env = await botEnv(t);
  const bot = await env.open();
  const ask = adminTokenRequests();
  const { token } = await ask(bot);
  const logs = [];
  t.mock.method(console, "error", (...args) => logs.push(args));
  const rng = t.mock.method(crypto, "randomBytes", () => { throw new Error(token); });
  syncBuiltinESMExports();
  t.after(() => { rng.mock.restore(); syncBuiltinESMExports(); });
  const failed = await ask(bot, CHAT, token);
  assert.equal(failed.code, "CHAT_ADMIN_TOKEN_FAILED");
  assert.equal(JSON.stringify(failed).includes(token), false);
  assert.equal((await ask(bot)).token, token);
  rng.mock.mockImplementation(() => Buffer.from(token.slice("chatadm_".length), "base64url"));
  assert.equal((await ask(bot, CHAT, token)).code, "CHAT_ADMIN_TOKEN_FAILED", "repeated RNG output is not a rotation");
  assert.equal((await ask(bot)).token, token);
  assert.equal(env.page.frames.some((frame) => frame.type === "chat:admin-token:changed"), false);
  rng.mock.restore();
  syncBuiltinESMExports();
  assert.equal((await ask(bot, CHAT, token)).type, "chat:admin-token:consumed");
  assert.notEqual((await ask(bot)).token, token);
  assert.equal(JSON.stringify(logs).includes(token), false);
});

test("chat:admins returns every administrator only to the requesting bot, without requiring cached messages", async (t) => {
  const env = await botEnv(t, { chats: [SQUARE] });
  env.store.setChannels([{ channelId: SQUARE, kind: "square", name: "社群聊天室" }]);
  env.provider.admins = Array.from({ length: 125 }, (_, index) => ({
    userId: `p${String(index).padStart(32, "0")}`,
    displayName: `管理員 ${index}`,
    role: index === 0 ? "admin" : "coAdmin",
    ...(index % 2 === 0 ? { pictureId: `picture-${index}` } : {}),
  }));
  const first = await env.open();
  const second = await env.open();
  const hello = first.frames.find((frame) => frame.type === "hello");
  assert.equal(hello.protocol === 2 && Array.isArray(hello.capabilities) && hello.capabilities.includes("chat:admins"), true);
  assert.equal(hello.serverVersion, "test");
  assert.equal(env.page.frames.find((frame) => frame.type === "hello").capabilities?.includes("chat:admins") ?? false, false);
  first.socket.send(JSON.stringify({ type: "chat:admins:get", requestId: "admins-all", chatId: SQUARE }));
  assert.deepEqual(await first.until((frame) => frame.requestId === "admins-all"), {
    type: "chat:admins", requestId: "admins-all", chatId: SQUARE, ownMemberId: env.provider.ownMemberId, admins: env.provider.admins,
  });
  assert.deepEqual(env.provider.calls.filter(([kind]) => kind === "admins"), [["admins", { channelId: SQUARE, kind: "square" }]]);
  await settle();
  assert.equal(second.frames.some((frame) => frame.type === "chat:admins"), false);
  assert.equal(env.page.frames.some((frame) => frame.type === "chat:admins"), false);
  env.page.socket.send(JSON.stringify({ type: "chat:admins:get", requestId: "browser", chatId: SQUARE }));
  assert.equal((await env.page.until((frame) => frame.code === "UNKNOWN_TYPE")).code, "UNKNOWN_TYPE");
  assert.equal(env.provider.calls.filter(([kind]) => kind === "admins").length, 1);
});

test("chat:admins validates requests, hides unknown or disallowed chats and rejects unsupported chats before calling LINE", async (t) => {
  const unknown = `m${"c".repeat(32)}`;
  const disallowed = `m${"b".repeat(32)}`;
  const env = await botEnv(t, { chats: [CHAT, SQUARE, unknown] });
  env.store.setChannels([
    { channelId: CHAT, kind: "group", name: "群組" },
    { channelId: SQUARE, kind: "square", name: "社群聊天室" },
    { channelId: disallowed, kind: "square", name: "不可見聊天室" },
  ]);
  const bot = await env.open();
  const ask = async (frame) => {
    bot.socket.send(JSON.stringify({ type: "chat:admins:get", ...frame }));
    return bot.until((reply) => reply.type === "error" && reply.requestId === frame.requestId);
  };
  for (const frame of [
    { requestId: "no-chat" },
    { requestId: "bad-chat", chatId: "not-a-chat" },
    { requestId: "numeric-chat", chatId: 42 },
  ]) assert.equal((await ask(frame)).code, "INVALID_REQUEST");
  for (const requestId of [undefined, "invalid id", "a".repeat(65), 42]) {
    const before = bot.frames.filter((frame) => frame.type === "error").length;
    bot.socket.send(JSON.stringify({ type: "chat:admins:get", requestId, chatId: SQUARE }));
    await bot.until(() => bot.frames.filter((frame) => frame.type === "error").length > before);
    const error = bot.frames.filter((frame) => frame.type === "error").at(-1);
    assert.equal(error.code, "INVALID_REQUEST");
    assert.equal(error.requestId, undefined);
  }
  const missing = await ask({ requestId: "unknown", chatId: unknown });
  const hidden = await ask({ requestId: "disallowed", chatId: disallowed });
  assert.equal(missing.code, "UNKNOWN_CHAT");
  assert.equal(hidden.code, "UNKNOWN_CHAT");
  assert.equal(missing.message, hidden.message);
  // Use another connection so validation attempts do not consume this request's shared budget.
  const supportedCheck = await env.open();
  supportedCheck.socket.send(JSON.stringify({ type: "chat:admins:get", requestId: "group", chatId: CHAT }));
  assert.equal((await supportedCheck.until((frame) => frame.requestId === "group")).code, "CHAT_ADMINS_UNSUPPORTED");
  await env.login.logout();
  supportedCheck.socket.send(JSON.stringify({ type: "chat:admins:get", requestId: "signed-out", chatId: SQUARE }));
  assert.equal((await supportedCheck.until((frame) => frame.requestId === "signed-out")).code, "UNKNOWN_CHAT");
  assert.equal(env.provider.calls.some(([kind]) => kind === "admins"), false);
});

test("chat:admins provider failures return only a generic requester-only error", async (t) => {
  const logs = [];
  t.mock.method(console, "error", (...args) => logs.push(args));
  const env = await botEnv(t, { chats: [SQUARE] });
  env.store.setChannels([{ channelId: SQUARE, kind: "square", name: "社群聊天室" }]);
  env.provider.adminsError = new Error("private administrator and upstream credentials");
  const bot = await env.open();
  const other = await env.open();
  bot.socket.send(JSON.stringify({ type: "chat:admins:get", requestId: "failed-admins", chatId: SQUARE }));
  const error = await bot.until((frame) => frame.requestId === "failed-admins");
  assert.equal(error.type, "error");
  assert.equal(error.code, "CHAT_ADMINS_FAILED");
  assert.equal(JSON.stringify(error).includes(env.provider.adminsError.message), false);
  await settle();
  assert.equal(other.frames.some((frame) => frame.requestId === "failed-admins"), false);
  assert.equal(env.page.frames.some((frame) => frame.requestId === "failed-admins"), false);
  assert.equal(JSON.stringify(logs).includes(env.provider.adminsError.message), false, "upstream details must not enter local logs either");
});

test("chat:admins drops delayed results and failures across logout and a later login", async (t) => {
  for (const failure of [false, true]) await t.test(failure ? "failure" : "result", async (t) => {
    const env = await botEnv(t, { chats: [SQUARE] });
    env.store.setChannels([{ channelId: SQUARE, kind: "square", name: "社群聊天室" }]);
    const bot = await env.open();
    let started;
    const beginning = new Promise((resolve) => { started = resolve; });
    let finish;
    let reject;
    const pending = new Promise((resolve, fail) => { finish = resolve; reject = fail; });
    env.provider.fetchChatAdmins = () => { started(); return pending; };
    bot.socket.send(JSON.stringify({ type: "chat:admins:get", requestId: "old-admins", chatId: SQUARE }));
    await beginning;
    await env.login.logout();
    await env.login.restore();
    await settle();
    if (failure) reject(new Error("old account data"));
    else finish({ ownMemberId: env.provider.ownMemberId, admins: [{ userId: `p${"e".repeat(32)}`, displayName: "舊帳號管理員", role: "admin" }] });
    await settle();
    bot.socket.send(JSON.stringify({ type: "profile:get", requestId: "new-account" }));
    await bot.until((frame) => frame.requestId === "new-account");
    assert.equal(bot.frames.some((frame) => frame.requestId === "old-admins"), false);
    assert.equal(env.page.frames.some((frame) => frame.requestId === "old-admins"), false);
  });
});

test("chat:admins shares the per-connection history and profile rate limit", async (t) => {
  const env = await botEnv(t, { chats: [SQUARE] });
  env.store.setChannels([{ channelId: SQUARE, kind: "square", name: "社群聊天室" }]);
  const bot = await env.open();
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  bot.socket.send(JSON.stringify({ type: "history:fetch", requestId: "budget-history", chatId: SQUARE }));
  for (let i = 0; i < 8; i += 1) bot.socket.send(JSON.stringify({ type: "profile:get", requestId: `budget-profile-${i}` }));
  bot.socket.send(JSON.stringify({ type: "chat:admins:get", requestId: "budget-admins", chatId: SQUARE }));
  assert.equal((await bot.until((frame) => frame.requestId === "budget-admins")).type, "chat:admins");
  bot.socket.send(JSON.stringify({ type: "chat:admins:get", requestId: "limited-admins", chatId: SQUARE }));
  assert.equal((await bot.until((frame) => frame.requestId === "limited-admins")).code, "RATE_LIMITED");
  assert.equal(env.provider.calls.filter(([kind]) => kind === "admins").length, 1);
});

const ADMIN = `p${"a".repeat(32)}`;
const CO_ADMIN = `p${"b".repeat(32)}`;
const SECOND_SQUARE = `m${"b".repeat(32)}`;
const adminEntry = (userId = ADMIN) => ({ userId, displayName: "管理員", role: "admin" });

async function adminBotEnv(t) {
  const env = await botEnv(t, { chats: [SQUARE, SECOND_SQUARE] });
  env.provider.channels = [SQUARE, SECOND_SQUARE].map((channelId) => ({ channelId, kind: "square", name: "社群" }));
  env.store.setChannels(env.provider.channels);
  env.provider.admins = [adminEntry()];
  let nextId = 0;
  const ask = async (bot, type, payload = {}) => {
    const requestId = `admins-${++nextId}`;
    bot.socket.send(JSON.stringify({ type, requestId, chatId: SQUARE, ...payload }));
    return bot.until((frame) => frame.requestId === requestId);
  };
  const mention = (bot, userId = ADMIN, chatId = SQUARE) => ask(bot, "message:send", {
    chatId, text: "@管理員", mentions: [{ userId, start: 0, end: 4 }],
  });
  return { ...env, ask, mention };
}

test("redeeming a chat token never grants mention or LINE admin permissions", async (t) => {
  const env = await adminBotEnv(t);
  const bot = await env.open();
  const first = await env.ask(bot, "chat:admin-token:get");
  assert.equal((await env.mention(bot)).code, "INVALID_REQUEST");
  assert.equal((await env.ask(bot, "chat:admin-token:consume", { token: first.token })).type, "chat:admin-token:consumed");
  assert.equal((await env.mention(bot)).code, "INVALID_REQUEST");
  assert.equal(env.provider.calls.length, 0);
  assert.equal(env.apiTokens.verify(env.token), true);
  assert.equal(env.apiTokens.verify(first.token), false);
});

test("queried silent admins may be mentioned only by that bot in that chat, not by pages or reconnects", async (t) => {
  const env = await adminBotEnv(t);
  const bot = await env.open();
  const other = await env.open();
  assert.equal((await env.mention(bot)).code, "INVALID_REQUEST", "no grant before lookup");
  assert.equal((await env.ask(bot, "chat:admins:get")).type, "chat:admins");
  assert.equal((await env.mention(bot)).type, "sent");
  assert.equal((await env.mention(other)).code, "INVALID_REQUEST");
  assert.equal((await env.mention(env.page)).code, "INVALID_REQUEST");
  assert.equal((await env.mention(bot, ADMIN, SECOND_SQUARE)).code, "INVALID_REQUEST");
  assert.equal((await env.mention(bot, CO_ADMIN)).code, "INVALID_REQUEST", "arbitrary members stay forbidden");
  await new Promise((resolve) => { bot.socket.once("close", resolve); bot.socket.close(); });
  const reconnected = await env.open();
  assert.equal((await env.mention(reconnected)).code, "INVALID_REQUEST");
  assert.equal(env.provider.calls.filter(([kind]) => kind === "text").length, 1);
});

test("mixed mentions require every target and cached-speaker permission ends on eviction", async (t) => {
  const env = await adminBotEnv(t);
  const bot = await env.open();
  const speaker = `p${"c".repeat(32)}`;
  const unknown = `p${"d".repeat(32)}`;
  env.store.upsert({ ...older("1001", 10), channelId: SQUARE, channelKind: "square", senderId: speaker }, false);
  await env.ask(bot, "chat:admins:get");
  const mentionMany = (ids) => env.ask(bot, "message:send", {
    text: ids.map(() => "@人").join(" "),
    mentions: ids.map((userId, index) => ({ userId, start: index * 3, end: index * 3 + 2 })),
  });
  assert.equal((await mentionMany([ADMIN, speaker, speaker])).type, "sent");
  assert.equal((await mentionMany([ADMIN, unknown])).code, "INVALID_REQUEST");
  assert.equal((await mentionMany([speaker, unknown])).code, "INVALID_REQUEST");
  for (let index = 0; index < 500; index++) {
    env.store.upsert({ ...older(String(2000 + index), 20 + index), channelId: SQUARE, channelKind: "square", senderId: unknown }, false);
  }
  assert.equal((await mentionMany([ADMIN, speaker])).code, "INVALID_REQUEST");
  assert.equal((await env.mention(bot)).type, "sent", "eviction does not revoke this connection's administrator grant");
  assert.equal(env.provider.calls.filter(([kind]) => kind === "text").length, 2);
});

test("a refresh immediately revokes old admin mentions, including empty, failed and rate-limited lookups", async (t) => {
  for (const mode of ["empty", "failure", "limited"]) await t.test(mode, async (t) => {
    t.mock.method(console, "error", () => {});
    const env = await adminBotEnv(t);
    const bot = await env.open();
    t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
    await env.ask(bot, "chat:admins:get");
    assert.equal((await env.mention(bot)).type, "sent");
    const pending = Promise.withResolvers();
    const started = Promise.withResolvers();
    env.provider.fetchChatAdmins = () => { started.resolve(); return pending.promise; };
    if (mode === "limited") {
      for (let i = 0; i < 9; i += 1) await env.ask(bot, "profile:get");
    }
    const refreshing = env.ask(bot, "chat:admins:get");
    if (mode === "limited") assert.equal((await refreshing).code, "RATE_LIMITED");
    else await started.promise;
    assert.equal((await env.mention(bot)).code, "INVALID_REQUEST", "revoked before the lookup finishes");
    if (mode === "failure") pending.reject(new Error("unavailable"));
    else pending.resolve({ ownMemberId: env.provider.ownMemberId, admins: [] });
    if (mode !== "limited") assert.equal((await refreshing).type, mode === "failure" ? "error" : "chat:admins");
    assert.equal((await env.mention(bot)).code, "INVALID_REQUEST", "failure never restores the old grant");
    assert.equal(env.provider.calls.filter(([kind]) => kind === "text").length, 1);
  });
});

test("out-of-order admin results or failures cannot overwrite the newest grant", async (t) => {
  for (const failure of [false, true]) await t.test(failure ? "old failure" : "old success", async (t) => {
    t.mock.method(console, "error", () => {});
    const env = await adminBotEnv(t);
    const bot = await env.open();
    const started = Promise.withResolvers();
    const pending = Promise.withResolvers();
    env.provider.fetchChatAdmins = () => { started.resolve(); return pending.promise; };
    const old = env.ask(bot, "chat:admins:get");
    await started.promise;
    env.provider.fetchChatAdmins = async () => ({ ownMemberId: env.provider.ownMemberId, admins: [adminEntry(CO_ADMIN)] });
    assert.equal((await env.ask(bot, "chat:admins:get")).type, "chat:admins");
    if (failure) pending.reject(new Error("old lookup failed"));
    else pending.resolve({ ownMemberId: env.provider.ownMemberId, admins: [adminEntry()] });
    assert.equal((await old).code, "CHAT_ADMINS_FAILED");
    assert.equal((await env.mention(bot)).code, "INVALID_REQUEST");
    assert.equal((await env.mention(bot, CO_ADMIN)).type, "sent");
    assert.equal(env.provider.calls.filter(([kind]) => kind === "text").length, 1);
  });
});

test("logout and account replacement clear admin grants and require a fresh membership result", async (t) => {
  const env = await adminBotEnv(t);
  const bot = await env.open();
  await env.ask(bot, "chat:admins:get");
  assert.equal((await env.mention(bot)).type, "sent");
  await env.login.logout();
  assert.equal((await env.mention(bot)).code, "UNKNOWN_CHAT");
  env.provider.getProfile = () => ({ userId: `u${"e".repeat(32)}`, displayName: "另一帳號" });
  env.provider.ownMemberId = `p${"e".repeat(32)}`;
  env.provider.admins = [adminEntry(CO_ADMIN)];
  await env.login.restore();
  await settle();
  assert.equal((await env.mention(bot)).code, "INVALID_REQUEST");
  const result = await env.ask(bot, "chat:admins:get");
  assert.equal(result.ownMemberId, env.provider.ownMemberId);
  assert.equal((await env.mention(bot)).code, "INVALID_REQUEST");
  assert.equal((await env.mention(bot, CO_ADMIN)).type, "sent");
});

test("everything outside send, history, chat admins, profile and ping is unknown to a bot", async (t) => {
  const env = await botEnv(t);
  const bot = await env.open();
  const frames = [
    { type: "auth:start" }, { type: "auth:logout" }, { type: "chat:read", chatId: CHAT, messageId: "11" },
    { type: "stickers:list", requestId: "s1" }, { type: "channels:refresh" }, { type: "api:token:create" }, { type: "api:token:revoke" },
    { type: "message:unsend", requestId: "u1", chatId: CHAT, messageId: "11" },
    { type: "message:react", requestId: "r1", chatId: CHAT, messageId: "11", reaction: "NICE" },
    { type: "chat:admins", requestId: "obsolete", chatId: SQUARE },
    { type: "scam:check", requestId: "k1", chatId: CHAT, messageId: "11" },
  ];
  for (const frame of frames) bot.socket.send(JSON.stringify(frame));
  await bot.until(() => bot.frames.filter((frame) => frame.type === "error").length === frames.length);
  assert.deepEqual([...new Set(bot.frames.filter((frame) => frame.type === "error").map((frame) => frame.code))], ["UNKNOWN_TYPE"]);
  assert.equal(env.login.state, "ready");
  assert.equal(env.apiTokens.verify(env.token), true);
  assert.equal(env.provider.calls.some((call) => call[0] === "read" || call[0] === "stickers" || call[0] === "unsend" || call[0] === "react"), false);
  bot.socket.send(JSON.stringify({ type: "ping" }));
});

test("bots share one send budget per minute across connections, on top of the per-connection limit", async (t) => {
  const env = await botEnv(t, { sendsPerMinute: 2 });
  const first = await env.open();
  const second = await env.open();
  first.socket.send(JSON.stringify({ type: "message:send", requestId: "b1", chatId: CHAT, text: "1" }));
  second.socket.send(JSON.stringify({ type: "message:send", requestId: "b2", chatId: CHAT, text: "2" }));
  await first.until((frame) => frame.type === "sent");
  await second.until((frame) => frame.type === "sent");
  second.socket.send(JSON.stringify({ type: "message:send", requestId: "b3", chatId: CHAT, text: "3" }));
  assert.equal((await second.until((frame) => frame.requestId === "b3")).code, "RATE_LIMITED");
  first.socket.send(JSON.stringify({ type: "message:send", requestId: "b4", chatId: CHAT, text: "4" }));
  assert.equal((await first.until((frame) => frame.requestId === "b4")).code, "RATE_LIMITED");
  assert.equal(env.provider.calls.filter((call) => call[0] === "text").length, 2);
});

test("regenerating or revoking the token disconnects bots at once and invalidates the old one", async (t) => {
  const env = await botEnv(t);
  const bot = await env.open();
  const closed = new Promise((resolve) => bot.socket.once("close", resolve));
  env.page.socket.send(JSON.stringify({ type: "api:token:create" }));
  const next = await env.page.until((frame) => frame.type === "api:token" && frame.token !== env.token);
  assert.equal(await closed, 1008);
  await assert.rejects(env.bot().opened, (error) => error.status === 403);
  const fresh = connect(env.port, { Authorization: `Bearer ${next.token}` }, "/api/ws");
  t.after(() => fresh.socket.close());
  await fresh.opened;
  const freshClosed = new Promise((resolve) => fresh.socket.once("close", resolve));
  env.page.socket.send(JSON.stringify({ type: "api:token:revoke" }));
  assert.equal(await freshClosed, 1008);
  await env.page.until((frame) => frame.type === "api:state" && frame.hasToken === false);
  await assert.rejects(connect(env.port, { Authorization: `Bearer ${next.token}` }, "/api/ws").opened, (error) => error.status === 403);
  assert.equal((await readFile(join(env.root, "config.yaml"), "utf8")).includes("token"), false);
});

test("at most four bots stay connected at once", async (t) => {
  const env = await botEnv(t);
  for (let i = 0; i < 4; i += 1) await env.open();
  await assert.rejects(env.bot().opened, (error) => error.status === 429);
});

// ---- CLI (login / logout / token) ----

function cliIo(answer = true) {
  const io = { out: [], err: [], questions: [] };
  io.api = { out: (line) => io.out.push(line), err: (line) => io.err.push(line), confirm: async (question) => { io.questions.push(question); return answer; } };
  return io;
}

test("cli token makes a new bot token, prints only it on stdout and cuts the old one off", async (t) => {
  const env = await botEnv(t);
  const bot = await env.open();
  const closed = new Promise((resolve) => bot.socket.once("close", resolve));
  const io = cliIo();
  assert.equal(await runCli(["token"], io.api, { host: "127.0.0.1", port: env.port }), 0);
  assert.equal(io.questions.length, 1, "replacing a live token asks first");
  assert.equal(io.out.length, 1);
  assert.match(io.out[0], /^linejs_[A-Za-z0-9_-]{43}$/);
  assert.notEqual(io.out[0], env.token);
  assert.equal(await closed, 1008);
  assert.equal(env.apiTokens.verify(io.out[0]), true);
  assert.equal(env.apiTokens.verify(env.token), false);
  const fresh = connect(env.port, { Authorization: `Bearer ${io.out[0]}` }, "/api/ws");
  t.after(() => fresh.socket.close());
  await fresh.opened;
});

test("cli token respects a refusal, --yes and a disabled API", async (t) => {
  const env = await botEnv(t);
  const target = { host: "127.0.0.1", port: env.port };
  const declined = cliIo(false);
  assert.equal(await runCli(["token"], declined.api, target), 0);
  assert.deepEqual(declined.out, []);
  assert.equal(env.apiTokens.verify(env.token), true, "a declined replacement changes nothing");
  const forced = cliIo(false);
  assert.equal(await runCli(["token", "--yes"], forced.api, target), 0);
  assert.equal(forced.questions.length, 0);
  assert.equal(env.apiTokens.verify(env.token), false);

  const off = await start(t);
  await off.login.restore();
  const refused = cliIo();
  assert.equal(await runCli(["token", "--yes"], refused.api, { host: "127.0.0.1", port: off.port }), 1);
  assert.deepEqual(refused.out, []);
  assert.match(refused.err.join("\n"), /api\.enabled/);
});

test("cli token --revoke asks first, cuts bots off and leaves no token; without a token it is a no-op", async (t) => {
  const env = await botEnv(t);
  const target = { host: "127.0.0.1", port: env.port };
  const declined = cliIo(false);
  assert.equal(await runCli(["token", "--revoke"], declined.api, target), 0);
  assert.equal(env.apiTokens.verify(env.token), true, "a declined revoke changes nothing");

  const bot = await env.open();
  const closed = new Promise((resolve) => bot.socket.once("close", resolve));
  const io = cliIo();
  assert.equal(await runCli(["token", "--revoke"], io.api, target), 0);
  assert.equal(io.questions.length, 1);
  assert.deepEqual(io.out, [], "revoking prints no token");
  assert.match(io.err.join("\n"), /已撤銷/);
  assert.equal(await closed, 1008);
  assert.equal(env.apiTokens.verify(env.token), false);
  assert.equal(env.apiTokens.exists, false);
  await assert.rejects(env.bot().opened, (error) => error.status === 403);

  const nothing = cliIo();
  assert.equal(await runCli(["token", "--revoke", "--yes"], nothing.api, target), 0);
  assert.equal(nothing.questions.length, 0);
  assert.match(nothing.err.join("\n"), /沒有 Token/);
});

test("cli login shows the QR code and PIN in the terminal, never the raw URL, and finishes when LINE confirms", async (t) => {
  const env = await start(t, { restore: false });
  await env.login.restore();
  const io = cliIo();
  const done = runCli(["login"], io.api, { host: "127.0.0.1", port: env.port });
  while (!env.provider.callbacks) await new Promise((resolve) => setTimeout(resolve, 10));
  env.provider.callbacks.onQRUrl("https://example.invalid/cli-only-qr");
  env.provider.callbacks.onPinCode("246810");
  while (!io.err.join("\n").includes("246810")) await new Promise((resolve) => setTimeout(resolve, 10));
  env.provider.finish();
  assert.equal(await done, 0);
  const shown = io.err.join("\n");
  assert.match(shown, /[▀▄█]/, "a drawn QR code");
  assert.equal(shown.includes("cli-only-qr"), false);
  assert.match(shown, /已登入：測試帳號/);
  assert.equal(env.login.state, "ready");
  assert.deepEqual(io.out, []);
});

test("cli login says so when already signed in or when a login is already running", async (t) => {
  const signedIn = await start(t);
  await signedIn.login.restore();
  const io = cliIo();
  assert.equal(await runCli(["login"], io.api, { host: "127.0.0.1", port: signedIn.port }), 0);
  assert.match(io.err.join("\n"), /已經登入[\s\S]*已登入：測試帳號/);

  const busy = await start(t, { restore: false });
  await busy.login.restore();
  const page = connect(busy.port, { Origin: `http://127.0.0.1:${busy.port}`, Cookie: busy.cookie });
  t.after(() => page.socket.close());
  await page.opened;
  await page.until((frame) => frame.type === "auth:state" && frame.state === "idle");
  page.socket.send(JSON.stringify({ type: "auth:start" }));
  await page.until((frame) => frame.type === "auth:state" && frame.state === "authenticating");
  const second = cliIo();
  assert.equal(await runCli(["login"], second.api, { host: "127.0.0.1", port: busy.port }), 1);
  assert.match(second.err.join("\n"), /已有登入程序/);
  busy.provider.finish();
});

test("cli logout asks first, signs out, and passes on an unconfirmed remote logout", async (t) => {
  const env = await start(t);
  await env.login.restore();
  const target = { host: "127.0.0.1", port: env.port };
  const declined = cliIo(false);
  assert.equal(await runCli(["logout"], declined.api, target), 0);
  assert.equal(env.login.state, "ready");
  env.provider.logoutResult = { remoteRevoked: false };
  const io = cliIo();
  assert.equal(await runCli(["logout", "--yes"], io.api, target), 0);
  assert.equal(env.login.state, "idle");
  assert.equal(io.questions.length, 0);
  assert.match(io.err.join("\n"), /已清除本機登入資料，但無法確認 LINE 端已登出/);
  assert.match(io.err.join("\n"), /已登出/);
  const again = cliIo();
  assert.equal(await runCli(["logout", "--yes"], again.api, target), 0);
  assert.match(again.err.join("\n"), /沒有登入/);
});

test("cli reports a missing service and bad commands without a stack trace", async (t) => {
  const probe = await start(t);
  const dead = { host: "127.0.0.1", port: await freePort() };
  const io = cliIo();
  assert.equal(await runCli(["token", "--yes"], io.api, dead), 1);
  assert.match(io.err.join("\n"), /npm start/);
  for (const args of [["bogus"], ["login", "extra"], ["token", "--force"], ["logout", "--revoke"]]) {
    const bad = cliIo();
    assert.equal(await runCli(args, bad.api, { host: "127.0.0.1", port: probe.port }), 2);
    assert.match(bad.err.join("\n"), /用法/);
  }
  const help = cliIo();
  assert.equal(await runCli([], help.api, { host: "127.0.0.1", port: probe.port }), 0);
});

test("a ping is answered with a pong, for pages and bots alike", async (t) => {
  const { port, cookie } = await start(t);
  const client = connect(port, { Origin: `http://127.0.0.1:${port}`, Cookie: cookie });
  t.after(() => client.socket.close());
  await client.opened;
  client.socket.send(JSON.stringify({ type: "ping" }));
  await client.until((frame) => frame.type === "pong");
  const env = await botEnv(t);
  const bot = await env.open();
  bot.socket.send(JSON.stringify({ type: "ping" }));
  await bot.until((frame) => frame.type === "pong");
});

test("a connection that stops answering pings is closed by the next heartbeat; one that answers stays", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { port, cookie } = await start(t);
  const headers = { Origin: `http://127.0.0.1:${port}`, Cookie: cookie };
  const healthy = connect(port, headers);
  const silent = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers, autoPong: false });
  t.after(() => { healthy.socket.close(); silent.close(); });
  await healthy.opened;
  await new Promise((resolve, reject) => { silent.once("open", resolve); silent.once("error", reject); });
  const silentClosed = new Promise((resolve) => silent.once("close", resolve));
  let pings = 0;
  healthy.socket.on("ping", () => { pings += 1; });
  // First round: both get a ping; the healthy one pongs (ws does that by itself), the silent one does not.
  t.mock.timers.tick(30_000);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(silent.readyState, WebSocket.OPEN, "one missed pong is not yet fatal");
  // Second round: the silent socket is terminated, the healthy one is pinged again.
  t.mock.timers.tick(30_000);
  await silentClosed;
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(healthy.socket.readyState, WebSocket.OPEN);
  assert.equal(pings, 2);
});

const GROUP_MEMBER = `u${"1".repeat(32)}`;
const SQUARE_MEMBER = `p${"c".repeat(32)}`;

async function memberEnv(t) {
  const env = await botEnv(t, { chats: [CHAT, SQUARE] });
  env.provider.channels = [
    { channelId: CHAT, kind: "group", name: "群組" },
    { channelId: OTHER, kind: "group", name: "清單外群組" },
    { channelId: SQUARE, kind: "square", name: "社群" },
    { channelId: `u${"9".repeat(32)}`, kind: "user", name: "朋友" },
  ];
  env.store.setChannels(env.provider.channels);
  let nextId = 0;
  const ask = async (client, type, payload) => {
    const requestId = `member-${++nextId}`;
    client.socket.send(JSON.stringify({ type, requestId, ...payload }));
    return client.until((frame) => frame.requestId === requestId);
  };
  const removals = () => env.provider.calls.filter(([kind]) => kind === "remove").map((call) => call.slice(1));
  return { ...env, ask, removals };
}

test("pages and bots learn their own membership; bots only for allowed group and OpenChat chats", async (t) => {
  const env = await memberEnv(t);
  const bot = await env.open();
  assert.ok(bot.frames.find((frame) => frame.type === "hello").capabilities.includes("chat:members"));
  env.provider.membershipRole = "coAdmin";
  assert.deepEqual(await env.ask(bot, "chat:membership:get", { chatId: SQUARE }), {
    type: "chat:membership", requestId: "member-1", chatId: SQUARE, memberId: env.provider.ownMemberId, role: "coAdmin",
  });
  env.provider.membershipRole = undefined;
  const plain = await env.ask(env.page, "chat:membership:get", { chatId: SQUARE });
  assert.equal(plain.type, "chat:membership");
  assert.equal("role" in plain, false, "an ordinary member has no role");
  assert.deepEqual(await env.ask(env.page, "chat:membership:get", { chatId: CHAT }), { type: "chat:membership", requestId: "member-3", chatId: CHAT, memberId: "u-me" });
  assert.equal((await env.ask(bot, "chat:membership:get", { chatId: OTHER })).code, "UNKNOWN_CHAT");
  assert.equal((await env.ask(env.page, "chat:membership:get", { chatId: OTHER })).type, "chat:membership", "pages are not scoped");
  assert.equal((await env.ask(env.page, "chat:membership:get", { chatId: `u${"9".repeat(32)}` })).code, "MEMBERSHIP_UNSUPPORTED");
  env.provider.membershipError = new Error("offline");
  const failed = await env.ask(bot, "chat:membership:get", { chatId: SQUARE });
  assert.equal(failed.code, "MEMBERSHIP_FAILED");
  assert.equal(JSON.stringify(failed).includes("offline"), false);
});

test("members are removed through the adapter with the chat kind's id, blocking only in OpenChat", async (t) => {
  const env = await memberEnv(t);
  const bot = await env.open();
  // Refusals still spend the send budget (5/s): the mocked clock gives each request its own second.
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  assert.deepEqual(await env.ask(bot, "chat:member:remove", { chatId: SQUARE, memberId: SQUARE_MEMBER, block: true }), {
    type: "chat:member:removed", requestId: "member-1", chatId: SQUARE, memberId: SQUARE_MEMBER, block: true,
  });
  assert.equal((await env.ask(bot, "chat:member:remove", { chatId: SQUARE, memberId: SQUARE_MEMBER })).block, false, "block defaults to a plain kick");
  assert.equal((await env.ask(env.page, "chat:member:remove", { chatId: CHAT, memberId: GROUP_MEMBER, block: false })).type, "chat:member:removed");
  assert.deepEqual(env.removals(), [
    [{ channelId: SQUARE, kind: "square" }, SQUARE_MEMBER, true],
    [{ channelId: SQUARE, kind: "square" }, SQUARE_MEMBER, false],
    [{ channelId: CHAT, kind: "group" }, GROUP_MEMBER, false],
  ]);
  const refused = [
    [bot, { chatId: OTHER, memberId: GROUP_MEMBER }, "UNKNOWN_CHAT"],
    [env.page, { chatId: `u${"9".repeat(32)}`, memberId: GROUP_MEMBER }, "MEMBER_REMOVE_UNSUPPORTED"],
    [env.page, { chatId: CHAT, memberId: GROUP_MEMBER, block: true }, "MEMBER_REMOVE_UNSUPPORTED"],
    [env.page, { chatId: CHAT, memberId: SQUARE_MEMBER }, "INVALID_REQUEST"],
    [bot, { chatId: SQUARE, memberId: GROUP_MEMBER }, "INVALID_REQUEST"],
    [bot, { chatId: SQUARE, memberId: "p-short" }, "INVALID_REQUEST"],
    [bot, { chatId: SQUARE, memberId: SQUARE_MEMBER, block: "yes" }, "INVALID_REQUEST"],
    [bot, { chatId: SQUARE }, "INVALID_REQUEST"],
  ];
  for (const [client, payload, code] of refused) {
    t.mock.timers.tick(1_000);
    assert.equal((await env.ask(client, "chat:member:remove", payload)).code, code, JSON.stringify(payload));
  }
  assert.equal(env.removals().length, 3, "refused requests never reach LINE");
  env.provider.removeError = new Error("not allowed: secret");
  const failed = await env.ask(bot, "chat:member:remove", { chatId: SQUARE, memberId: SQUARE_MEMBER });
  assert.equal(failed.code, "MEMBER_REMOVE_FAILED");
  assert.equal(JSON.stringify(failed).includes("secret"), false);
  env.provider.removeError = undefined;
  await env.login.logout();
  assert.equal((await env.ask(bot, "chat:member:remove", { chatId: SQUARE, memberId: SQUARE_MEMBER })).code, "UNKNOWN_CHAT");
  assert.equal(env.removals().length, 4);
});

test("member removal shares the connection's send budget; membership lookups share the history budget", async (t) => {
  const env = await memberEnv(t);
  const bot = await env.open();
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  for (let i = 0; i < 5; i += 1) assert.equal((await env.ask(bot, "chat:member:remove", { chatId: SQUARE, memberId: SQUARE_MEMBER })).type, "chat:member:removed");
  assert.equal((await env.ask(bot, "chat:member:remove", { chatId: SQUARE, memberId: SQUARE_MEMBER })).code, "RATE_LIMITED");
  assert.equal((await env.ask(bot, "message:send", { chatId: CHAT, text: "滿了" })).code, "RATE_LIMITED");
  assert.equal((await env.ask(bot, "chat:membership:get", { chatId: SQUARE })).type, "chat:membership", "a different budget");
  for (let i = 0; i < 9; i += 1) await env.ask(bot, "profile:get", {});
  assert.equal((await env.ask(bot, "chat:membership:get", { chatId: SQUARE })).code, "RATE_LIMITED");
  assert.equal((await env.ask(env.page, "chat:member:remove", { chatId: CHAT, memberId: GROUP_MEMBER })).type, "chat:member:removed", "other sockets have their own budgets");
});

test("OpenChat messages of others are deleted through the adapter for pages and bots; everyone sees them taken back", async (t) => {
  const env = await memberEnv(t);
  const bot = await env.open();
  assert.ok(bot.frames.find((frame) => frame.type === "hello").capabilities.includes("chat:message-delete"));
  const said = (messageId, channelId, channelKind, senderId) =>
    env.hub.handleMessage({ messageId, channelId, channelKind, senderId, senderName: "成員", text: "洗版", contentType: "NONE", createdAt: Number(messageId) }, "new");
  said("801", SQUARE, "square", SQUARE_MEMBER);
  said("802", SQUARE, "square", SQUARE_MEMBER);
  said("803", CHAT, "group", GROUP_MEMBER);
  said("804", OTHER, "group", GROUP_MEMBER);
  // This account's own OpenChat message, under the member id its sends come back with: taken back, never deleted.
  env.provider.sendText = async (channel, text) => env.provider.outgoing(channel, { messageId: "805", text, senderId: env.provider.ownMemberId });
  assert.equal((await env.ask(env.page, "message:send", { chatId: SQUARE, text: "我的" })).type, "sent");
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });

  assert.deepEqual(await env.ask(bot, "chat:message:delete", { chatId: SQUARE, messageId: "801" }), {
    type: "chat:message:deleted", requestId: "member-2", chatId: SQUARE, messageId: "801",
  });
  const unsent = { type: "message:unsend", chatId: SQUARE, messageId: "801" };
  assert.deepEqual(await bot.until((frame) => frame.type === "message:unsend"), unsent);
  assert.deepEqual(await env.page.until((frame) => frame.type === "message:unsend"), unsent);
  assert.equal(env.store.get("801", SQUARE).unsent, true);
  t.mock.timers.tick(1_000);
  assert.equal((await env.ask(env.page, "chat:message:delete", { chatId: SQUARE, messageId: "802" })).type, "chat:message:deleted");
  const deletes = () => env.provider.calls.filter(([kind]) => kind === "delete").map((call) => call.slice(1));
  assert.deepEqual(deletes(), [[{ channelId: SQUARE, kind: "square" }, "801"], [{ channelId: SQUARE, kind: "square" }, "802"]]);

  const refused = [
    [bot, { chatId: SQUARE, messageId: "801" }, "INVALID_REQUEST", "already taken back"],
    [bot, { chatId: SQUARE, messageId: "805" }, "INVALID_REQUEST", "this account's own message"],
    [bot, { chatId: SQUARE, messageId: "999" }, "INVALID_REQUEST", "a message this server never showed"],
    [bot, { chatId: SQUARE, messageId: "../801" }, "INVALID_REQUEST", "not a LINE message id"],
    [bot, { chatId: SQUARE }, "INVALID_REQUEST", "no message id"],
    [env.page, { chatId: CHAT, messageId: "803" }, "MESSAGE_DELETE_UNSUPPORTED", "groups have no managers' delete"],
    [bot, { chatId: OTHER, messageId: "804" }, "UNKNOWN_CHAT", "outside api.chats"],
  ];
  for (const [client, payload, code, why] of refused) {
    t.mock.timers.tick(1_000);
    assert.equal((await env.ask(client, "chat:message:delete", payload)).code, code, why);
  }
  assert.equal(deletes().length, 2, "refused requests never reach LINE");

  said("806", SQUARE, "square", SQUARE_MEMBER);
  env.provider.deleteError = new Error("no permission: secret");
  t.mock.timers.tick(1_000);
  const failed = await env.ask(bot, "chat:message:delete", { chatId: SQUARE, messageId: "806" });
  assert.equal(failed.code, "MESSAGE_DELETE_FAILED");
  assert.equal(JSON.stringify(failed).includes("secret"), false);
  assert.equal(env.store.get("806", SQUARE).unsent, undefined, "a refused delete leaves the message shown");
  env.provider.deleteError = undefined;

  // Same budget as sends: five changes a second per connection.
  t.mock.timers.tick(1_000);
  for (let i = 0; i < 5; i += 1) await env.ask(bot, "chat:message:delete", { chatId: SQUARE, messageId: "999" });
  assert.equal((await env.ask(bot, "chat:message:delete", { chatId: SQUARE, messageId: "806" })).code, "RATE_LIMITED");
  assert.equal((await env.ask(bot, "message:send", { chatId: CHAT, text: "滿了" })).code, "RATE_LIMITED");
});

test("a late sender detail reaches pages as message:edit without an edited mark; bots get nothing and unknown or taken-back messages are ignored", async (t) => {
  const env = await botEnv(t);
  const bot = await env.open();
  const base = { messageId: "501", channelId: CHAT, channelKind: "group", senderId: "u1", senderName: "成員", text: "嗨", contentType: "NONE", createdAt: 10 };
  env.hub.handleMessage(base, "new");
  await env.page.until((frame) => frame.type === "message" && frame.message.messageId === "501");
  await bot.until((frame) => frame.type === "message" && frame.message.messageId === "501");
  env.hub.handleMessage({ ...base, senderName: "小明", senderPictureId: "avatar-p-abc" }, "sender");
  const edit = await env.page.until((frame) => frame.type === "message:edit" && frame.message.messageId === "501");
  assert.deepEqual(edit.message, { ...base, senderName: "小明", senderPictureId: "avatar-p-abc" });
  assert.equal("editedAt" in edit.message, false);
  assert.equal(env.store.channelOf(CHAT).lastMessage.senderName, "小明", "the list preview follows");
  env.hub.handleMessage({ ...base, senderName: "小明", senderPictureId: "avatar-p-abc" }, "sender");
  env.hub.handleMessage({ ...base, messageId: "999", senderName: "沒這則" }, "sender");
  env.hub.handleUnsend(CHAT, "501");
  env.hub.handleMessage({ ...base, senderName: "收回後" }, "sender");
  bot.socket.send(JSON.stringify({ type: "ping" }));
  await bot.until((frame) => frame.type === "pong");
  env.page.socket.send(JSON.stringify({ type: "ping" }));
  await env.page.until((frame) => frame.type === "pong");
  assert.equal(bot.frames.filter((frame) => frame.type === "message:edit").length, 0, "bots never see sender-only edits");
  assert.equal(env.page.frames.filter((frame) => frame.type === "message:edit").length, 1, "identical, unknown and taken-back messages send nothing");
});

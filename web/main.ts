import QRCode from "qrcode";
import "./style.css";
import { REACTION_KINDS, type AuthState, type Channel, type MemberRole, type Message, type MessageCard, type Profile, type ReactionKind, type Reactions, type TextEmoji, type TextMention } from "../src/model/dto.js";
import type { ClientFrame, ListenState, ServerFrame } from "../src/ws/protocol.js";
import { createComposer, type MentionCandidate } from "./composer.js";
import { confirmDialog } from "./dialog.js";
import { createAvatar } from "./avatar.js";
import { mediaElement } from "./media.js";
import { linkifiedNodes } from "./links.js";
import { createRoleBadge } from "./badge.js";
import { enableLongPress, showMenu, type MenuItem } from "./menu.js";
import { registerServiceWorker } from "./pwa.js";
import { createUpdateNotice } from "./update.js";
import { copyImage, downloadMedia } from "./save.js";
import { createNotifier } from "./notify.js";
import { CONTENT_LABEL, cardTitle, dayLabel, formatBytes, formatTime, listTime, previewOf } from "./format.js";
import { SearchWindow } from "./searchWindow.js";
import { CHAT_MESSAGE_LIMIT, TOTAL_MESSAGE_LIMIT, retainedRange } from "./retention.js";

const $ = <T extends HTMLElement>(selector: string): T => document.querySelector<T>(selector)!;
const login = $<HTMLElement>("#login");
const app = $<HTMLDivElement>("#app");
const status = $<HTMLParagraphElement>("#status");
const start = $<HTMLButtonElement>("#start");
const qrBox = $<HTMLDivElement>("#qr-box");
const canvas = $<HTMLCanvasElement>("#qr");
const pin = $<HTMLParagraphElement>("#pin");
const meName = $<HTMLElement>("#me-name");
const meAvatar = $<HTMLSpanElement>("#me-avatar");
const listenState = $<HTMLSpanElement>("#listen-state");
const filter = $<HTMLInputElement>("#filter");
const channelList = $<HTMLUListElement>("#channels");
const channelsEmpty = $<HTMLParagraphElement>("#channels-empty");
const channelTitle = $<HTMLHeadingElement>("#channel-title");
const channelAvatar = $<HTMLSpanElement>("#channel-avatar");
const channelMeta = $<HTMLSpanElement>("#channel-meta");
const messageList = $<HTMLDivElement>("#messages");
const searchToggle = $<HTMLButtonElement>("#search-toggle");
const searchBar = $<HTMLDivElement>("#search-bar");
const messageSearch = $<HTMLInputElement>("#message-search");
const searchCount = $<HTMLSpanElement>("#search-count");
const searchClose = $<HTMLButtonElement>("#search-close");
const logoutButton = $<HTMLButtonElement>("#logout");
const tabChats = $<HTMLButtonElement>("#tab-chats");
const tabFriends = $<HTMLButtonElement>("#tab-friends");
const chatsUnread = $<HTMLSpanElement>("#chats-unread");
const notice = createUpdateNotice($<HTMLElement>("#notice"));
const offline = $<HTMLElement>("#offline");
const menuButton = $<HTMLButtonElement>("#menu");
const drawerBackdrop = $<HTMLElement>("#drawer-backdrop");
const adminTokenToggle = $<HTMLButtonElement>("#admin-token-toggle");
const adminTokenDialog = $<HTMLDialogElement>("#admin-token-dialog");
const adminTokenChannel = $<HTMLParagraphElement>("#admin-token-channel");
const adminTokenValue = $<HTMLTextAreaElement>("#admin-token-value");
const adminTokenStatus = $<HTMLParagraphElement>("#admin-token-status");
const adminTokenRefresh = $<HTMLButtonElement>("#admin-token-refresh");
const adminTokenCopy = $<HTMLButtonElement>("#admin-token-copy");
const adminTokenClose = $<HTMLButtonElement>("#admin-token-close");

// Below 720px the sidebar is an off-canvas drawer opened from the hamburger button.
function setDrawer(open: boolean): void {
  app.dataset.drawer = open ? "open" : "closed";
  drawerBackdrop.hidden = !open;
  menuButton.ariaExpanded = String(open);
  menuButton.ariaLabel = open ? "關閉選單" : "開啟選單";
}
menuButton.addEventListener("click", () => setDrawer(app.dataset.drawer !== "open"));
drawerBackdrop.addEventListener("click", () => setDrawer(false));
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && app.dataset.drawer === "open") setDrawer(false);
  // Cmd/Ctrl+K: search the loaded messages (the browser's own find stays on Cmd/Ctrl+F).
  if (event.key.toLowerCase() === "k" && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && signedIn) {
    event.preventDefault();
    if (searching) messageSearch.focus();
    else searchToggle.click();
  }
});

const KIND_LABEL: Record<Channel["kind"], string> = { user: "好友", group: "群組", room: "聊天室", square: "社群" };
const LISTEN_LABEL: Record<ListenState, string> = { starting: "啟動中", listening: "即時接收中", reconnecting: "LINE 重新連線中" };

let socket: WebSocket | undefined;
let reconnectDelay = 1000;
let authState: AuthState | undefined;
let signedIn = false;
let channels: Channel[] = [];
const channelsById = new Map<string, Channel>();
let channelOrderDirty = false;
let orderedFriends: Channel[] | undefined;
// Channel frames replace objects, so renamed channels receive a fresh search key.
let channelSearchNames = new WeakMap<Channel, string>();
let messages: Record<string, Message[]> = {};
let messageIndices: Record<string, Map<string, number>> = {};
const unorderedChats = new Set<string>();
const retainedChats = new Set<string>();
const trimmedNewer = new Set<string>();
let retainedCount = 0;
let evictedCount = 0;
const retentionNote = document.createElement("p");
retentionNote.id = "retention-note";
retentionNote.role = "status";
messageList.parentElement!.before(retentionNote);
let shownRetentionCount = -1;
let shownEvictionCount = -1;
let shownHistoryWindow = false;

function updateRetentionNote(): void {
  const historyWindow = selected !== undefined && trimmedNewer.has(selected);
  if (shownRetentionCount === retainedCount && shownEvictionCount === evictedCount && shownHistoryWindow === historyWindow) return;
  const text = `只搜尋目前保留訊息：每聊天室最多 ${CHAT_MESSAGE_LIMIT} 則、全部最多 ${TOTAL_MESSAGE_LIMIT.toLocaleString()} 則；目前 ${retainedCount.toLocaleString()} 則。` +
    (evictedCount ? `已移出 ${evictedCount.toLocaleString()} 則；較早訊息可向上載入，回到聊天室會重新載入最新訊息。` : "較早訊息可向上載入。") +
    (historyWindow ? "目前閱讀歷史窗口；按「最新訊息」返回。" : "") +
    "引用跳轉與提及候選僅涵蓋目前保留範圍。";
  if (retentionNote.textContent !== text) retentionNote.textContent = text;
  shownRetentionCount = retainedCount;
  shownEvictionCount = evictedCount;
  shownHistoryWindow = historyWindow;
}

function indexMessages(list: readonly Message[]): Map<string, number> {
  const indices = new Map<string, number>();
  for (let index = 0; index < list.length; index += 1) indices.set(list[index]!.messageId, index);
  return indices;
}

function orderedMessages(channelId: string): Message[] {
  const list = messages[channelId] ?? [];
  if (unorderedChats.delete(channelId)) {
    list.sort((a, b) => a.createdAt - b.createdAt);
    messageIndices[channelId] = indexMessages(list);
  }
  return list;
}
let unread: Record<string, number> = {};
// Chats opened (read) on this page, and chats whose unread count this page has changed itself:
// for every other chat the badge follows LINE's own count from the channel list.
let opened = new Set<string>();
let liveCounted = new Set<string>();
let lastChannelRefresh = Date.now();
let tab: "chats" | "friends" = "chats";
let selected: string | undefined;
let myUserId: string | undefined;
// Other members' read positions per chat (last message each has read), used for "已讀" labels.
let readPositions: Record<string, Record<string, bigint>> = {};
const sortedReadPositions = new WeakMap<Record<string, bigint>, bigint[]>();
let messageReadIds = new WeakMap<Message, bigint | null>();
// OpenChat chat → the member id this account's sends came back with there (it differs from myUserId).
let mySquareSenders: Record<string, string> = {};
// Group / OpenChat chat → this account's standing there (OpenChat `role` is set when it manages the community).
// Asked when a chat is opened and kept a while: roles rarely change, and each answer costs LINE calls.
let memberships: Record<string, { role?: MemberRole; at: number }> = {};
const MEMBERSHIP_FRESH_MS = 5 * 60 * 1000;
let membershipSequence = 0;
// requestId → chat, so a late answer or error is matched to its chat.
let pendingMembership: Record<string, string> = {};
// Where the "未讀" divider sits in the chat that was just opened; dropped when switching chats.
let unreadFrom: { channelId: string; messageId: string; count: number } | undefined;
// Newest message id per chat already reported to the server as read.
let reportedRead: Record<string, bigint> = {};
// True while the page and the service speak incompatible protocols: no frame but the next hello is trusted.
let halted = false;
let readTimer: ReturnType<typeof setTimeout> | undefined;

// Searching looks through what is already loaded (every chat's messages) and jumps to a hit on click.
let searching = false;
// Canonical matching/highlighting query; the input retains the user's original text.
let searchQuery = "";
let searchTimer: ReturnType<typeof setTimeout> | undefined;

interface HistoryState { cursor?: string; hasMore: boolean; loading: boolean; loaded: boolean; failed: boolean; restart?: boolean }
let historyOf: Record<string, HistoryState> = {};
let pendingHistory: Record<string, string> = {};

function send(frame: ClientFrame): boolean {
  if (socket?.readyState !== WebSocket.OPEN) return false;
  socket.send(JSON.stringify(frame));
  return true;
}
let adminTokenChat: string | undefined;
let adminTokenPending: { requestId: string; chatId: string } | undefined;
let adminTokenTimer: ReturnType<typeof setTimeout> | undefined;
let adminTokenSequence = 0;
let adminTokenVersion = 0;

function clearAdminToken(): void {
  adminTokenVersion++;
  clearTimeout(adminTokenTimer);
  adminTokenPending = undefined;
  adminTokenValue.value = "";
  adminTokenCopy.disabled = true;
  adminTokenRefresh.disabled = false;
  adminTokenStatus.textContent = "";
}

function closeAdminToken(): void {
  clearAdminToken();
  adminTokenChat = undefined;
  adminTokenChannel.textContent = "";
  if (adminTokenDialog.open) adminTokenDialog.close();
}

function requestAdminToken(): void {
  clearAdminToken();
  const chatId = adminTokenChat;
  if (!adminTokenDialog.open || !signedIn || !chatId || chatId !== selected || !channelsById.has(chatId)) return;
  const requestId = `admin-token-${++adminTokenSequence}`;
  if (!send({ type: "chat:admin-token:get", requestId, chatId })) {
    adminTokenStatus.textContent = "連線中斷，請重新連線後再試。";
    return;
  }
  adminTokenPending = { requestId, chatId };
  adminTokenRefresh.disabled = true;
  adminTokenStatus.textContent = "正在讀取權杖…";
  adminTokenTimer = setTimeout(() => {
    if (adminTokenPending?.requestId !== requestId) return;
    clearAdminToken();
    adminTokenStatus.textContent = "讀取逾時，請按「重新讀取」再試。";
  }, 15_000);
}

adminTokenToggle.addEventListener("click", () => {
  if (!signedIn || !selected || !channelsById.has(selected)) return;
  closeAdminToken();
  adminTokenChat = selected;
  adminTokenChannel.textContent = channelsById.get(selected)!.name;
  adminTokenDialog.showModal();
  adminTokenClose.focus();
  requestAdminToken();
});
adminTokenRefresh.addEventListener("click", requestAdminToken);
adminTokenClose.addEventListener("click", closeAdminToken);
adminTokenDialog.addEventListener("cancel", (event) => {
  event.preventDefault();
  closeAdminToken();
});
adminTokenDialog.addEventListener("close", () => {
  // A queued close event from an earlier opening must not erase a newly opened dialog.
  if (!adminTokenDialog.open) closeAdminToken();
});
adminTokenDialog.addEventListener("click", (event) => {
  if (event.target === adminTokenDialog) closeAdminToken();
});
adminTokenCopy.addEventListener("click", () => {
  if (!adminTokenDialog.open || adminTokenCopy.disabled || !adminTokenValue.value) return;
  const version = adminTokenVersion;
  if (!navigator.clipboard?.writeText) {
    adminTokenStatus.textContent = "此環境無法使用剪貼簿（需 HTTPS 或 localhost），請手動選取複製。";
    adminTokenValue.focus();
    adminTokenValue.select();
    return;
  }
  // Start the write in this user gesture, without an async permission/read step that could
  // resume after rotation. Late completion must not update a different token's dialog.
  void navigator.clipboard.writeText(adminTokenValue.value).then(() => {
    if (version === adminTokenVersion && adminTokenDialog.open) adminTokenStatus.textContent = "已複製；成功使用後此權杖會立即失效。";
  }, () => {
    if (version === adminTokenVersion && adminTokenDialog.open) adminTokenStatus.textContent = "無法複製，請手動選取權杖複製。";
  });
});

// Who the "@" list offers: people who have spoken in the open chat (the server only accepts those), newest first.
const composer = createComposer(send, {
  *candidates(): Iterable<MentionCandidate> {
    const seen = new Set<string>();
    const messages = orderedMessages(selected ?? "");
    for (let index = messages.length - 1; index >= 0; index--) {
      const message = messages[index]!;
      if (taggable(message) && !seen.has(message.senderId)) {
        seen.add(message.senderId);
        yield { userId: message.senderId, name: message.senderName, ...(message.senderPictureId ? { pictureId: message.senderPictureId } : {}) };
      }
    }
  },
  avatar: (person) => createAvatar(person.pictureId, person.name),
});
const notifier = createNotifier($<HTMLButtonElement>("#notify"), (chatId) => openChat(chatId));

function clearSecrets(): void {
  qrBox.hidden = true;
  canvas.getContext("2d")?.clearRect(0, 0, canvas.width, canvas.height);
  pin.textContent = "";
  pin.hidden = true;
}

function showLogin(text: string, canStart: boolean, label = "產生登入 QR code"): void {
  signedIn = false;
  app.hidden = true;
  login.hidden = false;
  status.textContent = text;
  start.textContent = label;
  start.hidden = false;
  start.disabled = !canStart;
}

function applyAuthState(state: AuthState): void {
  authState = state;
  if (state === "ready") return;
  closeAdminToken();
  if (signedIn) {
    // Session lost after login: fall back to the login view instead of a dead chat.
    clearTimeout(searchTimer);
    clearTimeout(readTimer);
    cancelMessageRender();
    messageDays = new WeakMap();
    messageReadIds = new WeakMap();
    searchText = new WeakMap();
    channelSearchNames = new WeakMap();
    searchWindow.clear();
    renderedSearchQuery = undefined;
    renderedSearchHits = [];
    searching = false;
    searchQuery = "";
    messageSearch.value = "";
    searchCount.textContent = "";
    searchBar.hidden = true;
    searchToggle.ariaPressed = "false";
    myUserId = undefined;
    notifier.clearAll();
    const viewer = $<HTMLDialogElement>("#viewer");
    viewer.close();
    const image = viewer.querySelector<HTMLImageElement>("img")!;
    image.onerror = null;
    image.removeAttribute("src");
    $<HTMLDialogElement>("#confirm").close("cancel");
    $<HTMLElement>("#confirm-title").textContent = "";
    $<HTMLElement>("#confirm-message").textContent = "";
    showMenu(0, 0, []);
    meName.textContent = "";
    meAvatar.replaceChildren();
    listenState.textContent = "";
    channelRows.clear();
    rendered.clear();
    dayDividers.clear();
    unseenBelow = 0;
    pinnedToBottom = true;
    channels = [];
    orderedFriends = undefined;
    channelsById.clear();
    channelOrderDirty = false;
    messages = {};
    messageIndices = {};
    unorderedChats.clear();
    unread = {};
    opened = new Set();
    liveCounted = new Set();
    selected = undefined;
    resetRetention();
    tab = "chats";
    filter.value = "";
    historyOf = {};
    pendingHistory = {};
    reportedRead = {};
    readPositions = {};
    mySquareSenders = {};
    memberships = {};
    pendingMembership = {};
    unreadFrom = undefined;
    composer.reset();
    renderChannels();
    drawMessages();
  }
  clearSecrets();
  if (state === "restoring") showLogin("正在復用 session…", false);
  else if (state === "idle") showLogin("尚無可復用的 session，請開始 QR 登入。", true);
  else if (state === "authenticating") showLogin("登入進行中；QR 只會顯示一次，若已錯過請等候失效後重試。", false);
  else showLogin("登入失敗或 QR 已失效，請重新產生。", true, "重新產生登入 QR code");
}

function enterChat(profile: Profile): void {
  signedIn = true;
  clearSecrets();
  login.hidden = true;
  app.hidden = false;
  if (!selected) setDrawer(true);
  meName.textContent = profile.displayName;
  meAvatar.replaceChildren(createAvatar(profile.pictureId, profile.displayName, { zoomable: true }));
  logoutButton.disabled = false;
  renderChannels();
  drawMessages();
}

// A friend belongs to the 聊天 tab only once there is a conversation with them;
// groups, rooms and OpenChats are always conversations.
function hasConversation(channel: Channel): boolean {
  return channel.kind !== "user" || channel.lastMessageAt !== undefined || (messages[channel.channelId]?.length ?? 0) > 0;
}

/** The newest message known for a chat: the server's list preview, unless this page has seen a newer one. */
function latestOf(channel: Channel): Message | undefined {
  const seen = messages[channel.channelId] ? orderedMessages(channel.channelId).at(-1) : undefined;
  const listed = channel.lastMessage;
  return seen && (!listed || seen.createdAt >= listed.createdAt) ? seen : listed;
}

/** Most recent activity first, then by name: the same order the server's snapshot arrives in. */
function sortChannels(): void {
  channels.sort((a, b) => (b.lastMessageAt ?? 0) - (a.lastMessageAt ?? 0) || a.name.localeCompare(b.name));
}

/** Takes LINE's unread count for a chat, unless this page has read or counted that chat itself. */
function applyUnread(channel: Channel): void {
  if (channel.channelId === selected || opened.has(channel.channelId) || liveCounted.has(channel.channelId)) return;
  if (channel.unreadCount) unread[channel.channelId] = channel.unreadCount;
  else delete unread[channel.channelId];
}

function renderTabs(): void {
  for (const [button, name] of [[tabChats, "chats"], [tabFriends, "friends"]] as const) {
    button.ariaSelected = String(tab === name);
    button.tabIndex = tab === name ? 0 : -1;
  }
  let total = 0;
  for (const id in unread) {
    const channel = channelsById.get(id);
    if (channel && hasConversation(channel)) total += unread[id]!;
  }
  chatsUnread.hidden = total === 0;
  chatsUnread.textContent = total > 99 ? "99+" : String(total);
}

// Drawn channel rows, reused while the channel, its badge, its preview, the tab and the day are unchanged.
const channelRows = new Map<string, { node: HTMLLIElement; channel: Channel; count: number | undefined; latest: Message | undefined; tab: "chats" | "friends"; day: string }>();

function channelRow(channel: Channel, count: number | undefined, latest: Message | undefined): HTMLLIElement {
  const item = document.createElement("li");
  item.role = "option";
  item.tabIndex = 0;
  item.dataset.channelId = channel.channelId;
  const head = document.createElement("span");
  head.className = "channel-head";
  const name = document.createElement("span");
  name.className = "channel-name";
  name.textContent = channel.name;
  head.append(name);
  item.append(createAvatar(channel.pictureId, channel.name), head);
  if (tab === "chats") {
    const at = Math.max(channel.lastMessageAt ?? 0, latest?.createdAt ?? 0);
    if (at > 0) {
      const time = document.createElement("time");
      time.className = "channel-time";
      time.dateTime = new Date(at).toISOString();
      time.textContent = listTime(at);
      head.append(time);
    }
    const sub = document.createElement("small");
    sub.className = "channel-sub";
    // The last message, named after its sender where there is more than one; otherwise what kind of chat it is.
    if (latest) sub.textContent = channel.kind === "user" || latest.contentType === "CHATEVENT" ? previewOf(latest) : `${latest.senderName}：${previewOf(latest)}`;
    else sub.textContent = KIND_LABEL[channel.kind] + (channel.memberCount ? ` · ${channel.memberCount} 人` : "");
    item.append(sub);
  }
  if (count) {
    const badge = document.createElement("span");
    badge.className = "badge";
    badge.textContent = count > 99 ? "99+" : String(count);
    item.append(badge);
  }
  return item;
}

// One collator for every render: measured about 3× faster than `localeCompare(…, "zh-TW")` when sorting
// a few thousand friends.
const friendOrder = new Intl.Collator("zh-TW");

function renderChannels(): void {
  if (channelOrderDirty) {
    sortChannels();
    channelOrderDirty = false;
  }
  const keyword = filter.value.trim().toLocaleLowerCase();
  // Reuse full friend ordering, but keep a narrow search cheap after channel data changes.
  const inTab = tab === "friends"
    ? (orderedFriends ?? channels.filter((channel) => channel.kind === "user"))
    : channels.filter(hasConversation);
  const visible = keyword ? inTab.filter((channel) => {
    let name = channelSearchNames.get(channel);
    if (name === undefined) {
      name = channel.name.toLocaleLowerCase();
      channelSearchNames.set(channel, name);
    }
    return name.includes(keyword);
  }) : inTab;
  if (tab === "friends" && !orderedFriends) {
    visible.sort((a, b) => friendOrder.compare(a.name, b.name));
    if (!keyword) orderedFriends = visible;
  }
  const day = new Date().toDateString();
  const nodes = visible.map((channel) => {
    const count = unread[channel.channelId];
    const latest = tab === "chats" ? latestOf(channel) : undefined;
    let row = channelRows.get(channel.channelId);
    if (!row || row.channel !== channel || row.count !== count || row.latest !== latest || row.tab !== tab || row.day !== day) {
      row = { node: channelRow(channel, count, latest), channel, count, latest, tab, day };
      channelRows.set(channel.channelId, row);
    }
    const ariaSelected = String(channel.channelId === selected);
    if (row.node.ariaSelected !== ariaSelected) row.node.ariaSelected = ariaSelected;
    return row.node;
  });
  // Rows of channels that are gone (logout, another account) are not kept around.
  if (channelRows.size > channels.length) {
    for (const id of channelRows.keys()) if (!channelsById.has(id)) channelRows.delete(id);
  }
  reconcile(channelList, nodes);
  filter.placeholder = tab === "friends" ? "搜尋好友" : "搜尋聊天";
  channelList.ariaLabel = tab === "friends" ? "好友" : "聊天";
  channelsEmpty.hidden = visible.length > 0;
  if (channels.length === 0) channelsEmpty.textContent = "載入中…若長時間沒有內容，請在 LINE 傳送一則訊息。";
  else if (keyword) channelsEmpty.textContent = "沒有符合的結果。";
  else channelsEmpty.textContent = tab === "friends" ? "尚無好友。" : "尚無聊天。";
  renderTabs();
}

channelList.addEventListener("contextmenu", (event) => {
  const id = chatAt(event.target);
  const channel = id ? channelsById.get(id) : undefined;
  if (!channel) return;
  event.preventDefault();
  showMenu(event.clientX, event.clientY, [{
    label: "顯示頻道 ID",
    action: () => {
      void confirmDialog({ title: channel.name, message: channel.channelId, confirmLabel: "複製 ID", cancelLabel: "關閉" }).then((copy) => {
        if (copy) void navigator.clipboard?.writeText(channel.channelId).catch(() => {});
      });
    },
  }]);
});

const meHeader = $<HTMLElement>("header.me");
meHeader.addEventListener("contextmenu", (event) => {
  const userId = myUserId;
  if (!userId || (event.target as Element).closest("button")) return;
  event.preventDefault();
  showMenu(event.clientX, event.clientY, [{
    label: "顯示我的 ID",
    action: () => {
      void confirmDialog({ title: meName.textContent || "我的 ID", message: userId, confirmLabel: "複製 ID", cancelLabel: "關閉" }).then((copy) => {
        if (copy) void navigator.clipboard?.writeText(userId).catch(() => {});
      });
    },
  }]);
});

// Bursts of frames (a reconnect snapshot, a busy group) rebuild the channel list once per frame drawn.
let channelsScheduled = false;
function scheduleChannels(): void {
  if (channelsScheduled) return;
  channelsScheduled = true;
  requestAnimationFrame(() => {
    channelsScheduled = false;
    renderChannels();
  });
}

const CONTINUE_WITHIN_MS = 5 * 60_000;

// True while the reader is at the newest message; media that finishes loading then keeps it in view.
let pinnedToBottom = true;
let mediaPinFrame: number | undefined;
function keepPinned(): void {
  if (!signedIn || searching || !pinnedToBottom || mediaPinFrame !== undefined) return;
  mediaPinFrame = requestAnimationFrame(() => {
    mediaPinFrame = undefined;
    if (signedIn && !searching && pinnedToBottom) messageList.scrollTop = messageList.scrollHeight;
  });
}

// "↓ 最新訊息" while the reader is away from the newest line; counts what arrived below meanwhile.
const jump = $<HTMLButtonElement>("#jump");
let unseenBelow = 0;
function updateJump(): void {
  const away = selected !== undefined && (trimmedNewer.has(selected) || messageList.scrollHeight - messageList.scrollTop - messageList.clientHeight > 200);
  if (!away) unseenBelow = 0;
  jump.hidden = searching || !away;
  const label = unseenBelow > 0 ? `↓ ${unseenBelow} 則新訊息` : "↓ 最新訊息";
  if (jump.textContent !== label) jump.textContent = label;
}
jump.addEventListener("click", () => {
  scrollToLatest();
  updateJump();
});

// Sending is the one moment the reader certainly wants the newest line, wherever they had scrolled
// to and whoever's id the echo carries (communities use another sender id): jump there and stay
// pinned while pictures and stickers finish loading.
function scrollToLatest(): void {
  if (selected && trimmedNewer.has(selected)) {
    dropRetainedChat(selected);
    drawMessages();
    requestHistory(selected);
  }
  pinnedToBottom = true;
  if (messageFrame !== undefined) pendingAnchor = "bottom";
  messageList.scrollTop = messageList.scrollHeight;
  keepPinned();
}

/**
 * Message text as DOM: mention ranges become tags, LINE emoji become small pictures (their stand-in text
 * when the picture fails), search hits become <mark>, the rest keeps links.
 * `hit` (a lower-cased query) only highlights when searching.
 */
function decorate(text: string, mentions: readonly TextMention[], hit: string, emojis: readonly TextEmoji[] = []): Node[] {
  if (mentions.length === 0 && emojis.length === 0 && !hit) return linkifiedNodes(text);
  const nodes: Node[] = [];
  const emit = (part: string, mention?: TextMention): void => {
    if (part === "") return;
    if (mention) {
      const tag = document.createElement("span");
      tag.className = mention.userId === undefined || mention.userId === myUserId ? "mention mention-me" : "mention";
      tag.textContent = part;
      nodes.push(tag);
      return;
    }
    if (hit) {
      const lower = part.toLocaleLowerCase();
      let at = 0;
      for (let found = lower.indexOf(hit); found !== -1; found = lower.indexOf(hit, found + hit.length)) {
        nodes.push(...linkifiedNodes(part.slice(at, found)));
        const mark = document.createElement("mark");
        mark.textContent = part.slice(found, found + hit.length);
        nodes.push(mark);
        at = found + hit.length;
      }
      nodes.push(...linkifiedNodes(part.slice(at)));
      return;
    }
    nodes.push(...linkifiedNodes(part));
  };
  // Both DTO lists are sorted; mentions retain precedence when ranges start together.
  let mentionIndex = 0;
  let emojiIndex = 0;
  let at = 0;
  while (mentionIndex < mentions.length || emojiIndex < emojis.length) {
    const mention = mentions[mentionIndex];
    const emoji = emojis[emojiIndex];
    const useMention = mention !== undefined && (emoji === undefined || mention.start <= emoji.start);
    const range = useMention ? mention! : emoji!;
    if (useMention) mentionIndex++;
    else emojiIndex++;
    if (range.start < at || range.end > text.length) continue;
    emit(text.slice(at, range.start));
    if (useMention) emit(text.slice(range.start, range.end), mention);
    else nodes.push(emojiImage(emoji!.emojiId, text.slice(range.start, range.end)));
    at = range.end;
  }
  emit(text.slice(at));
  return nodes;
}

function emojiImage(emojiId: string, standIn: string): HTMLImageElement {
  const image = document.createElement("img");
  image.className = "line-emoji";
  image.src = `/media/${emojiId}`;
  image.alt = standIn;
  image.addEventListener("load", keepPinned);
  image.addEventListener("error", () => image.replaceWith(standIn));
  return image;
}

/** A text made of LINE emoji alone (spaces aside), which LINE shows large. */
function emojiOnly(text: string, emojis: readonly TextEmoji[]): boolean {
  if (emojis.length === 0) return false;
  let at = 0;
  for (const emoji of emojis) {
    if (text.slice(at, emoji.start).trim() !== "") return false;
    at = emoji.end;
  }
  return text.slice(at).trim() === "";
}

function messageBody(message: Message): HTMLElement {
  if (message.decryptFailed || message.unsent) {
    const body = document.createElement("p");
    body.className = "placeholder";
    body.textContent = message.unsent ? (message.senderId === myUserId ? "你已收回訊息" : `${message.senderName} 已收回訊息`) : "無法解密此訊息";
    return body;
  }
  const media = message.mediaId ? mediaElement(message.contentType, message.mediaId, keepPinned) : undefined;
  if (media) return media;
  if (message.mediaId && message.contentType === "STICKER") {
    const image = document.createElement("img");
    image.className = "sticker";
    image.src = `/media/${message.mediaId}`;
    image.alt = "貼圖";
    image.loading = "lazy";
    image.addEventListener("load", keepPinned);
    image.addEventListener("error", () => {
      // The CDN may not have this sticker (or is unreachable): fall back to the type label.
      const fallback = document.createElement("p");
      fallback.className = "placeholder";
      fallback.textContent = "［貼圖］";
      image.replaceWith(fallback);
    });
    return image;
  }
  if (message.card) return cardNode(message.card);
  const body = document.createElement("p");
  if (message.text) {
    body.append(...decorate(message.text, message.mentions ?? [], "", message.emojis));
    if (emojiOnly(message.text, message.emojis ?? [])) body.className = "emoji-only";
  } else {
    body.className = "placeholder";
    body.textContent = `［${CONTENT_LABEL[message.contentType] ?? "不支援的內容"}］`;
  }
  return body;
}

/** A location, contact, file, rich or note card shown by what it says; nothing is fetched until the reader clicks. */
function cardNode(card: MessageCard): HTMLElement {
  const box = document.createElement("div");
  box.className = "card";
  const label = document.createElement("small");
  label.textContent = { location: "位置", contact: "聯絡人", file: card.kind === "file" && card.fileId ? "檔案" : "檔案（無法在此下載）", flex: "卡片訊息", note: "記事本" }[card.kind];
  const title = document.createElement("strong");
  title.textContent = cardTitle(card);
  box.append(label, title);
  const detail = card.kind === "location" && card.title && card.address ? card.address : card.kind === "file" && card.size !== undefined ? formatBytes(card.size) : undefined;
  if (detail) {
    const line = document.createElement("span");
    line.textContent = detail;
    box.append(line);
  }
  if (card.kind === "location") {
    // Opening a map is the reader's choice; nothing is requested until they click.
    const map = document.createElement("a");
    map.href = `https://www.google.com/maps/search/?api=1&query=${card.latitude},${card.longitude}`;
    map.target = "_blank";
    map.rel = "noopener noreferrer";
    map.textContent = "在地圖上開啟";
    box.append(map);
  }
  if (card.kind === "file" && card.fileId) {
    // The server answers with Content-Disposition: attachment, so the file is saved, never opened here.
    const download = document.createElement("a");
    download.href = `/media/${encodeURIComponent(card.fileId)}`;
    download.download = card.name;
    download.textContent = "下載";
    box.append(download);
  }
  return box;
}

/**
 * "已讀" (1:1) or "已讀 N" (groups) under each of my messages that someone has read; undefined where
 * receipts do not apply. Readers' positions are sorted once, then each message is a binary search.
 */
function readLabels(channelId: string, list: readonly Message[]): (string | undefined)[] {
  const readers = readPositions[channelId];
  if (!readers) return [];
  let positions = sortedReadPositions.get(readers);
  if (!positions) {
    positions = Object.values(readers).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    sortedReadPositions.set(readers, positions);
  }
  if (positions.length === 0) return [];
  return list.map((message) => {
    if (message.senderId !== myUserId || message.channelKind === "square") return undefined;
    let id = messageReadIds.get(message);
    if (id === undefined) {
      id = /^\d{1,20}$/.test(message.messageId) ? BigInt(message.messageId) : null;
      messageReadIds.set(message, id);
    }
    if (id === null) return undefined;
    // First reader position at or past this message: everyone from there on has read it.
    let low = 0;
    let high = positions.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (positions[middle]! < id) low = middle + 1;
      else high = middle;
    }
    const count = positions.length - low;
    if (count === 0) return undefined;
    return message.channelKind === "user" ? "已讀" : `已讀 ${count}`;
  });
}

// ---- Search over loaded messages -------------------------------------------------------

interface SearchHit {
  message: Message;
  channel: Channel | undefined;
}

const searchWindow = new SearchWindow<SearchHit>(messageList, ({ message, channel }) => searchRow(message, channel), ({ message }) => JSON.stringify([message.channelId, message.messageId]));
let renderedSearchQuery: string | undefined;
let renderedSearchHits: readonly SearchHit[] = [];
let searchText = new WeakMap<Message, { sender: string; body: string }>();

function searchHits(): SearchHit[] {
  const query = searchQuery;
  if (query === "") return [];
  const hits: SearchHit[] = [];
  for (const channelId of Object.keys(messages)) {
    const channel = channelsById.get(channelId);
    for (const message of orderedMessages(channelId)) {
      let text = searchText.get(message);
      if (!text) {
        text = {
          sender: message.senderName.toLocaleLowerCase(),
          body: (message.text ?? (message.card ? cardTitle(message.card) : "")).toLocaleLowerCase(),
        };
        searchText.set(message, text);
      }
      const { sender, body } = text;
      if (sender.includes(query) || body.includes(query)) hits.push({ message, channel });
    }
  }
  return hits.sort((a, b) => b.message.createdAt - a.message.createdAt);
}

function jumpToMessage(message: Message): void {
  closeSearch();
  if (selected !== message.channelId) openChat(message.channelId);
  const find = (): HTMLElement | undefined => rendered.get(message.messageId)?.node;
  const node = find() ?? (drawMessages(), find());
  if (!node) return;
  node.scrollIntoView({ block: "center", behavior: "smooth" });
  node.classList.add("flash");
  setTimeout(() => node.classList.remove("flash"), 1500);
}

function renderSearch(): void {
  const query = searchQuery;
  jump.hidden = true;
  const hits = searchHits();
  if (renderedSearchQuery === query && hits.length === renderedSearchHits.length &&
    hits.every((hit, index) => hit.message === renderedSearchHits[index]!.message && hit.channel === renderedSearchHits[index]!.channel)) return;
  searchCount.textContent = query === "" ? "" : hits.length + " 則";
  searchWindow.set(hits, query === "" ? "輸入文字；只搜尋目前保留訊息。" : hits.length === 0 ? "目前保留訊息沒有符合結果。" : `${hits.length} 則符合（只搜尋目前保留訊息）`, renderedSearchQuery !== query);
  renderedSearchQuery = query;
  renderedSearchHits = hits;
}

function searchRow(message: Message, channel: Channel | undefined): HTMLElement {
    const hit = searchQuery;
    const row = document.createElement("article");
    row.className = "message search-result";
    row.dataset.messageId = message.messageId;
    row.dataset.channelId = message.channelId;
    row.role = "button";
    row.tabIndex = 0;
    row.addEventListener("click", () => jumpToMessage(message));
    row.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      jumpToMessage(message);
    });
    row.append(createAvatar(message.senderPictureId, message.senderName));
    const main = document.createElement("div");
    main.className = "message-main";
    const head = document.createElement("header");
    const sender = document.createElement("strong");
    sender.textContent = message.senderName;
    const where = document.createElement("small");
    where.textContent = channel?.name ?? "";
    const when = document.createElement("time");
    when.textContent = formatTime(message.createdAt);
    head.append(sender, where, when);
    main.append(head);
    const body = document.createElement("p");
    if (message.unsent) {
      body.className = "placeholder";
      body.textContent = "（已收回的訊息）";
    } else if (message.text) {
      body.append(...decorate(message.text, message.mentions ?? [], hit, message.emojis));
    } else if (message.card) {
      body.append(...decorate(cardTitle(message.card), [], hit));
    } else {
      body.className = "placeholder";
      body.textContent = "［" + (CONTENT_LABEL[message.contentType] ?? "訊息") + "］";
    }
    main.append(body);
    row.append(main);
    return row;
}

function closeSearch(): void {
  clearTimeout(searchTimer);
  searching = false;
  searchWindow.clear();
  renderedSearchQuery = undefined;
  renderedSearchHits = [];
  searchQuery = "";
  messageSearch.value = "";
  searchBar.hidden = true;
  searchToggle.ariaPressed = "false";
  drawMessages();
}

searchToggle.addEventListener("click", () => {
  if (searching) return closeSearch();
  searching = true;
  searchBar.hidden = false;
  searchToggle.ariaPressed = "true";
  cancelMessageRender();
  rendered.clear();
  dayDividers.clear();
  renderSearch();
  messageSearch.focus();
});
searchClose.addEventListener("click", closeSearch);
messageSearch.addEventListener("input", () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    searchQuery = messageSearch.value.trim().toLocaleLowerCase();
    renderMessages("keep");
  }, 120);
});
messageSearch.addEventListener("keydown", (event) => {
  if (event.key === "Escape") closeSearch();
});

/** This account's own message: its own mid, or (in OpenChat) the member id its sends came back with. */
function isMine(message: Message): boolean {
  return message.senderId === myUserId || message.senderId === mySquareSenders[message.channelId];
}

/** Can this person be tagged? Anyone but me in a group, room or OpenChat. */
function taggable(message: Message): boolean {
  return message.channelKind !== "user" && !isMine(message) && message.senderId !== "";
}

async function takeBack(message: Message): Promise<void> {
  const confirmed = await confirmDialog({
    title: "收回訊息",
    message: "收回後，聊天室裡的所有人（包括你的其他裝置）都不會再看到這則訊息的內容。LINE 只允許收回一段時間內送出的訊息。",
    confirmLabel: "收回",
    danger: true,
  });
  if (confirmed) send({ type: "message:unsend", requestId: crypto.randomUUID(), chatId: message.channelId, messageId: message.messageId });
}

/** Asks the server whether this account may manage members of a group or OpenChat chat, unless a recent answer is kept. */
function requestMembership(chatId: string): void {
  const kind = channelsById.get(chatId)?.kind;
  if (kind !== "group" && kind !== "square") return;
  const known = memberships[chatId];
  if (known && Date.now() - known.at < MEMBERSHIP_FRESH_MS) return;
  if (Object.values(pendingMembership).includes(chatId)) return;
  const requestId = `membership-${++membershipSequence}`;
  if (send({ type: "chat:membership:get", requestId, chatId })) pendingMembership[requestId] = chatId;
}

/** Can this account remove the sender? Any other member in a group; in OpenChat only when it manages the community. */
function removable(message: Message): boolean {
  if (isMine(message) || message.unsent || message.contentType === "CHATEVENT") return false;
  if (message.channelKind === "group") return /^u[0-9a-f]{32}$/.test(message.senderId);
  return message.channelKind === "square" && memberships[message.channelId]?.role !== undefined && /^p[A-Za-z0-9]{10,64}$/.test(message.senderId);
}

async function removeMember(message: Message, block: boolean): Promise<void> {
  const place = message.channelKind === "square" ? "社群" : "群組";
  const confirmed = await confirmDialog({
    title: block ? "踢出並封鎖成員" : "踢出成員",
    message: block
      ? `將 ${message.senderName} 踢出這個社群，並封鎖對方再次加入。這會立刻改變真實的 LINE 社群，無法在這裡復原。`
      : `將 ${message.senderName} 踢出這個${place}。對方之後仍可再次加入；這會立刻改變真實的 LINE ${place}。`,
    confirmLabel: block ? "踢出並封鎖" : "踢出",
    danger: true,
  });
  if (confirmed) send({ type: "chat:member:remove", requestId: crypto.randomUUID(), chatId: message.channelId, memberId: message.senderId, block });
}

/** OpenChat admins and co-admins can delete someone else's message for everyone (own messages are taken back instead). */
function deletable(message: Message): boolean {
  return message.channelKind === "square" && memberships[message.channelId]?.role !== undefined && !isMine(message)
    && !message.unsent && message.contentType !== "CHATEVENT" && /^\d{1,24}$/.test(message.messageId);
}

async function deleteMessage(message: Message): Promise<void> {
  const confirmed = await confirmDialog({
    title: "刪除訊息",
    message: `刪除 ${message.senderName} 的這則訊息。社群裡的所有人都不會再看到它的內容；這會立刻改變真實的 LINE 社群，無法在這裡復原。`,
    confirmLabel: "刪除",
    danger: true,
  });
  if (confirmed) send({ type: "chat:message:delete", requestId: crypto.randomUUID(), chatId: message.channelId, messageId: message.messageId });
}

function openMessageMenu(message: Message, x: number, y: number): void {
  const items: MenuItem[] = [];
  // Replies point at LINE's numeric message id; local placeholders have none yet, and a message taken back cannot be answered.
  if (!message.unsent && /^\d{1,24}$/.test(message.messageId)) {
    items.push({ label: "回覆", action: () => composer.setReply({ messageId: message.messageId, senderName: message.senderName, preview: previewOf(message) }) });
  }
  if (taggable(message)) items.push({ label: `@ 提及 ${message.senderName}`, action: () => composer.insertMention({ userId: message.senderId, name: message.senderName }) });
  if (message.senderId) items.push({
    label: "顯示寄件者 ID",
    action: () => {
      void confirmDialog({ title: message.senderName, message: message.senderId, confirmLabel: "複製 ID", cancelLabel: "關閉" }).then((copy) => {
        if (copy) void navigator.clipboard?.writeText(message.senderId).catch(() => {});
      });
    },
  });
  if (message.text) items.push({ label: "複製文字", action: () => { void navigator.clipboard?.writeText(message.text!).catch(() => {}); } });
  if (message.mediaId && (message.contentType === "IMAGE" || message.contentType === "VIDEO")) {
    const mediaId = message.mediaId;
    const isImage = message.contentType === "IMAGE";
    // Only images can be copied: the clipboard has no video format. It also needs a secure context.
    if (isImage && typeof ClipboardItem !== "undefined" && navigator.clipboard) {
      items.push({ label: "複製圖片", action: () => { void copyImage(mediaId).catch(() => {}); } });
    }
    items.push({ label: isImage ? "下載圖片" : "下載影片", action: () => { void downloadMedia(mediaId).catch(() => {}); } });
  }
  if (reactable(message)) items.push({ label: "回應…", action: () => openReactionMenu(message, x, y) });
  if (isMine(message) && !message.unsent && /^\d{1,24}$/.test(message.messageId)) items.push({ label: "收回", action: () => { void takeBack(message); } });
  if (deletable(message)) items.push({ label: "刪除訊息", action: () => { void deleteMessage(message); } });
  if (removable(message)) {
    items.push({ label: `踢出 ${message.senderName}`, action: () => { void removeMember(message, false); } });
    if (message.channelKind === "square") items.push({ label: `踢出並封鎖 ${message.senderName}`, action: () => { void removeMember(message, true); } });
  }
  showMenu(x, y, items);
}

const REACTION_FACES: Record<ReactionKind, { face: string; name: string }> = {
  NICE: { face: "👍", name: "讚" }, LOVE: { face: "❤️", name: "愛心" }, FUN: { face: "😆", name: "好笑" },
  AMAZING: { face: "😲", name: "驚訝" }, SAD: { face: "😢", name: "難過" }, OMG: { face: "😱", name: "天啊" },
};

/** LINE accepts reactions on real (numeric id) messages that are still there. */
function reactable(message: Message): boolean {
  return !message.unsent && message.contentType !== "CHATEVENT" && /^\d{1,24}$/.test(message.messageId);
}

/** Picking the reaction already chosen takes it back, as in LINE. */
function react(message: Message, kind: ReactionKind): void {
  send({ type: "message:react", requestId: crypto.randomUUID(), chatId: message.channelId, messageId: message.messageId, reaction: message.reactions?.mine === kind ? null : kind });
}

function openReactionMenu(message: Message, x: number, y: number): void {
  showMenu(x, y, REACTION_KINDS.map((kind) => ({
    label: `${REACTION_FACES[kind].face} ${REACTION_FACES[kind].name}${message.reactions?.mine === kind ? "（取消）" : ""}`,
    action: () => react(message, kind),
  })));
}

/** Counts under the message; each chip toggles that reaction. */
function reactionsNode(message: Message, reactions: Reactions): HTMLElement {
  const box = document.createElement("div");
  box.className = "reactions";
  for (const kind of REACTION_KINDS) {
    const count = reactions.counts[kind];
    if (!count) continue;
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = reactions.mine === kind ? "reaction reaction-mine" : "reaction";
    chip.textContent = `${REACTION_FACES[kind].face} ${count}`;
    chip.title = reactions.mine === kind ? `${REACTION_FACES[kind].name}（你已回應，按一下取消）` : REACTION_FACES[kind].name;
    chip.disabled = !reactable(message);
    chip.addEventListener("click", () => react(message, kind));
    box.append(chip);
  }
  return box;
}

function quoteNode(message: Message, original: Message | undefined): HTMLElement {
  const quote = document.createElement("button");
  quote.type = "button";
  quote.className = "reply-quote";
  quote.textContent = original ? `${original.senderName}：${previewOf(original)}` : "原訊息不在目前保留範圍（可向上載入）";
  quote.disabled = !original;
  quote.dataset.replyTo = message.replyTo;
  return quote;
}

/** A drawn message and what it was drawn from: the node is reused while none of these change. */
interface RenderedMessage {
  node: HTMLElement;
  message: Message;
  continued: boolean;
  quoted: Message | undefined;
  /** The read label slot, updated in place (receipts change far more often than messages). */
  read: HTMLElement | undefined;
}

function messageNode(message: Message, continued: boolean, quoted: Message | undefined): RenderedMessage {
  if (message.contentType === "CHATEVENT" && message.text) {
    const notice = document.createElement("p");
    notice.className = "system-event";
    notice.dataset.messageId = message.messageId;
    notice.textContent = message.text;
    return { node: notice, message, continued, quoted, read: undefined };
  }
  // Menus, mentions and quote jumps are handled by delegated listeners on the message list.
  const item = document.createElement("article");
  item.className = continued ? "message continued" : "message";
  item.dataset.messageId = message.messageId;
  const main = document.createElement("div");
  main.className = "message-main";
  const when = formatTime(message.createdAt) + (message.editedAt ? "（已編輯）" : "");
  if (!continued) {
    const head = document.createElement("header");
    const sender = document.createElement("strong");
    sender.textContent = message.senderName;
    if (taggable(message)) {
      // Clicking another person's name tags them in the composer.
      sender.className = "mentionable";
      sender.role = "button";
      sender.tabIndex = 0;
      sender.title = `@ 提及 ${message.senderName}`;
    }
    head.append(sender);
    if (message.senderRole) head.append(createRoleBadge(message.senderRole));
    main.append(head);
    item.append(createAvatar(message.senderPictureId, message.senderName, { zoomable: true }));
  } else {
    // Same sender just above: no repeated avatar or name.
    item.append(document.createElement("span"));
  }
  if (message.replyTo) main.append(quoteNode(message, quoted));
  const row = document.createElement("div");
  row.className = "message-row";
  const meta = document.createElement("div");
  meta.className = "message-meta";
  const read = document.createElement("small");
  read.className = "read-state";
  read.hidden = true;
  // The time sits after the message, like LINE does.
  const time = document.createElement("time");
  time.textContent = when;
  meta.append(read, time);
  row.append(messageBody(message), meta);
  main.append(row);
  if (message.reactions && !message.unsent) main.append(reactionsNode(message, message.reactions));
  item.append(main);
  return { node: item, message, continued, quoted, read };
}

/**
 * Puts exactly `nodes` into `parent`, in order, touching only what changed. Nodes already in place stay
 * attached, so a playing video or voice message keeps playing and loaded pictures are not reloaded.
 */
function reconcile(parent: HTMLElement, nodes: readonly Node[]): void {
  let current = parent.firstChild;
  let matched = 0;
  while (current !== null && matched < nodes.length && nodes[matched] === current) {
    current = current.nextSibling;
    matched++;
  }
  // Appends and trailing removals do not need a full membership set or child-node snapshot.
  if (current === null) {
    while (matched < nodes.length) parent.appendChild(nodes[matched++]!);
    return;
  }
  if (matched === nodes.length) {
    while (current !== null) {
      const next: ChildNode | null = current.nextSibling;
      current.remove();
      current = next;
    }
    return;
  }

  const keep = new Set(nodes);
  for (const child of [...parent.childNodes]) if (!keep.has(child)) child.remove();
  let cursor = parent.firstChild;
  for (const node of nodes) {
    if (node === cursor) cursor = cursor.nextSibling;
    else parent.insertBefore(node, cursor);
  }
}

// What is on screen for the open chat, keyed by message id; dropped when another chat is opened.
const rendered = new Map<string, RenderedMessage>();
let renderedChannel: string | undefined;
const historyMarker = document.createElement("div");
historyMarker.className = "history-note";
const emptyMessages = document.createElement("p");
emptyMessages.className = "empty";
const historyRetry = document.createElement("button");
historyRetry.type = "button";
historyRetry.className = "ghost";
historyRetry.textContent = "載入失敗，點此重試";
historyRetry.addEventListener("click", () => { if (selected) requestHistory(selected); });
const unreadDivider = document.createElement("div");
unreadDivider.className = "unread-divider";
// One divider per calendar day shown, reused across renders like the messages.
let dayDividers = new Map<string, HTMLElement>();

/** The message drawn at (or around) an event target in the open chat. */
function messageAt(target: EventTarget | null): Message | undefined {
  const id = (target as Element | null)?.closest<HTMLElement>(".message")?.dataset.messageId;
  if (searching) return undefined;
  return id ? rendered.get(id)?.message : undefined;
}

// Touch screens open the same menus with a long press.
enableLongPress(messageList);
enableLongPress(channelList);
enableLongPress(meHeader);

messageList.addEventListener("contextmenu", (event) => {
  const message = messageAt(event.target);
  if (!message) return;
  event.preventDefault();
  openMessageMenu(message, event.clientX, event.clientY);
});
messageList.addEventListener("click", (event) => {
  const target = event.target as Element;
  const quote = target.closest<HTMLElement>(".reply-quote");
  if (quote) {
    const original = quote.dataset.replyTo ? rendered.get(quote.dataset.replyTo)?.node : undefined;
    if (!original) return;
    original.scrollIntoView({ block: "center", behavior: "smooth" });
    original.classList.add("flash");
    setTimeout(() => original.classList.remove("flash"), 1500);
    return;
  }
  const message = target.closest(".mentionable") ? messageAt(target) : undefined;
  if (message) composer.insertMention({ userId: message.senderId, name: message.senderName });
});
messageList.addEventListener("keydown", (event) => {
  if ((event.key !== "Enter" && event.key !== " ") || !(event.target as Element).closest(".mentionable")) return;
  const message = messageAt(event.target);
  if (!message) return;
  event.preventDefault();
  composer.insertMention({ userId: message.senderId, name: message.senderName });
});

type MessageAnchor = "bottom" | "keep" | "prepend";
let messageFrame: number | undefined;
let pendingAnchor: MessageAnchor | undefined;
let burstNearBottom: boolean | undefined;
const historyFill = new Set<string>();
let messageDays = new WeakMap<Message, string>();

function cancelMessageRender(): void {
  if (messageFrame !== undefined) cancelAnimationFrame(messageFrame);
  messageFrame = undefined;
  pendingAnchor = undefined;
  burstNearBottom = undefined;
  historyFill.clear();
}

function renderMessages(anchor: MessageAnchor = "bottom"): void {
  // An own send wins over history anchoring; prepends otherwise retain the old viewport.
  if (pendingAnchor !== "bottom" && (anchor !== "keep" || pendingAnchor === undefined)) pendingAnchor = anchor;
  if (messageFrame !== undefined) return;
  messageFrame = requestAnimationFrame(() => {
    const nextAnchor = pendingAnchor ?? "keep";
    const fill = [...historyFill];
    drawMessages(nextAnchor);
    for (const channelId of fill) {
      const state = historyOf[channelId];
      if (!searching && channelId === selected && state?.hasMore && (messageList.scrollHeight <= messageList.clientHeight + 40 || messageList.scrollTop < 80)) requestHistory(channelId);
    }
  });
}

function drawMessages(anchor: MessageAnchor = "bottom"): void {
  cancelMessageRender();
  updateRetentionNote();
  const channel = selected ? channelsById.get(selected) : undefined;
  adminTokenToggle.disabled = !signedIn || !channel || socket?.readyState !== WebSocket.OPEN;
  const title = channel?.name ?? "選擇一個聊天室";
  if (channelTitle.textContent !== title) channelTitle.textContent = title;
  // The header avatar is redrawn only when it would look different.
  const avatarKey = channel ? `${channel.channelId}\n${channel.pictureId ?? ""}\n${channel.name}` : "";
  if (channelAvatar.dataset.key !== avatarKey) {
    channelAvatar.dataset.key = avatarKey;
    channelAvatar.replaceChildren(...(channel ? [createAvatar(channel.pictureId, channel.name, { zoomable: true })] : []));
  }
  const meta = channel ? KIND_LABEL[channel.kind] + (channel.kind !== "user" && channel.memberCount ? ` · ${channel.memberCount} 人` : "") : "";
  if (channelMeta.textContent !== meta) channelMeta.textContent = meta;
  if (searching) {
    renderSearch();
    return;
  }
  const list = selected ? orderedMessages(selected) : [];
  const state = selected ? historyOf[selected] : undefined;
  if (renderedChannel !== selected) {
    rendered.clear();
    renderedChannel = selected;
  }
  const previousHeight = messageList.scrollHeight;
  const previousTop = messageList.scrollTop;
  // Re-renders that add a line (a read label, a divider) must not push the newest message out of view.
  const atBottom = previousHeight - previousTop - messageList.clientHeight < 8;
  const retainedAnchor = anchor !== "bottom" && !atBottom ? visibleMessageAnchor() : undefined;
  if (!channel || list.length === 0) {
    let label: string;
    if (!channel) label = "從左側選擇聊天室；新的訊息會即時出現在這裡。";
    else if (state?.loading || !state?.loaded) label = state?.failed ? "無法載入歷史訊息。" : "載入訊息中…";
    else label = "這個聊天室還沒有訊息。";
    if (emptyMessages.textContent !== label) emptyMessages.textContent = label;
    reconcile(messageList, channel && state?.failed ? [emptyMessages, historyRetry] : [emptyMessages]);
    rendered.clear();
    updateJump();
    return;
  }
  const nodes: Node[] = [];
  if (state) {
    if (!state.loading && state.failed) {
      if (historyRetry.parentNode !== historyMarker) historyMarker.replaceChildren(historyRetry);
    } else {
      const label = state.loading ? "載入更早的訊息…" : state.hasMore ? "向上捲動以載入更早的訊息" : "— 已經是最早的訊息 —";
      if (historyMarker.textContent !== label) historyMarker.textContent = label;
    }
    nodes.push(historyMarker);
  }
  const indices = messageIndices[channel.channelId];
  const labels = readLabels(channel.channelId, list);
  const divider = unreadFrom?.channelId === selected ? unreadFrom : undefined;
  const nextDays = new Map<string, HTMLElement>();
  list.forEach((message, index) => {
    const previous = list[index - 1];
    let day = messageDays.get(message);
    if (day === undefined) {
      day = new Date(message.createdAt).toDateString();
      messageDays.set(message, day);
    }
    const newDay = previous === undefined || messageDays.get(previous) !== day;
    if (newDay) {
      const line = dayDividers.get(day) ?? Object.assign(document.createElement("div"), { className: "day-divider" });
      // "今天"/"昨天" move on at midnight, so the text is refreshed on every render.
      const label = dayLabel(message.createdAt);
      if (line.textContent !== label) line.textContent = label;
      nextDays.set(day, line);
      nodes.push(line);
    }
    if (divider?.messageId === message.messageId) {
      unreadDivider.textContent = `${divider.count} 則未讀訊息`;
      nodes.push(unreadDivider);
    }
    const continued = previous !== undefined && !newDay && previous.contentType !== "CHATEVENT" && previous.senderId === message.senderId && message.createdAt - previous.createdAt < CONTINUE_WITHIN_MS;
    const quoteIndex = message.replyTo ? indices?.get(message.replyTo) : undefined;
    const quoted = quoteIndex === undefined ? undefined : list[quoteIndex];
    const known = rendered.get(message.messageId);
    const entry = known && known.message === message && known.continued === continued && known.quoted === quoted ? known : messageNode(message, continued, quoted);
    if (entry.read) {
      const label = labels[index];
      const hidden = label === undefined;
      if (entry.read.hidden !== hidden) entry.read.hidden = hidden;
      if (entry.read.textContent !== (label ?? "")) entry.read.textContent = label ?? "";
    }
    if (entry !== known) rendered.set(message.messageId, entry);
    nodes.push(entry.node);
  });
  if (rendered.size !== list.length) {
    for (const messageId of rendered.keys()) if (!indices?.has(messageId)) rendered.delete(messageId);
  }
  dayDividers = nextDays;
  reconcile(messageList, nodes);
  if (anchor === "bottom" || (anchor === "keep" && atBottom)) messageList.scrollTop = messageList.scrollHeight;
  // Older messages were inserted above: keep what the reader was looking at in place.
  else if (retainedAnchor || anchor === "prepend") {
    // Prepending can change sender grouping and replace the anchor's node.
    const anchorNode = retainedAnchor ? rendered.get(retainedAnchor.messageId)?.node : undefined;
    messageList.scrollTop = anchorNode && retainedAnchor
      ? previousTop + anchorNode.getBoundingClientRect().top - retainedAnchor.top
      : previousTop + (messageList.scrollHeight - previousHeight);
  }
  else messageList.scrollTop = previousTop;
  updateJump();
}

/** Adds or replaces messages of one chat, sorting once per batch rather than once per message. */
function mergeMessages(channelId: string, incoming: readonly Message[], older = false): void {
  const list = messages[channelId] ?? [];
  const previousLength = list.length;
  const at = (messageIndices[channelId] ??= new Map());
  for (const message of incoming) {
    const index = at.get(message.messageId);
    if (index !== undefined) {
      if (list[index]!.createdAt !== message.createdAt) unorderedChats.add(channelId);
      list[index] = message;
    }
    else {
      if (list.length > 0 && message.createdAt < list[list.length - 1]!.createdAt) unorderedChats.add(channelId);
      at.set(message.messageId, list.length);
      list.push(message);
    }
  }
  const anchorId = list.length > CHAT_MESSAGE_LIMIT && channelId === selected && !searching ? retentionAnchor() : undefined;
  messages[channelId] = list;
  retainedCount += list.length - previousLength;
  retainedChats.delete(channelId);
  retainedChats.add(channelId);
  enforceRetention(channelId, anchorId, older);
}

function visibleMessageAnchor(): { messageId: string; top: number } | undefined {
  const top = messageList.getBoundingClientRect().top;
  // The index is updated in place; its insertion order need not match the timeline.
  for (let node = messageList.firstElementChild; node; node = node.nextElementSibling) {
    const messageId = node.getAttribute("data-message-id");
    if (messageId === null || rendered.get(messageId)?.node !== node) continue;
    const rect = node.getBoundingClientRect();
    if (rect.bottom > top) return { messageId, top: rect.top };
  }
  return undefined;
}

function retentionAnchor(): string | undefined {
  const selection = window.getSelection();
  const element = selection?.anchorNode?.parentElement?.closest<HTMLElement>("[data-message-id]");
  if (selection && !selection.isCollapsed && element && messageList.contains(element)) return element.dataset.messageId;
  if (pinnedToBottom) return undefined;
  return visibleMessageAnchor()?.messageId;
}

function resetRetention(): void {
  retainedChats.clear();
  trimmedNewer.clear();
  retainedCount = 0;
  evictedCount = 0;
  updateRetentionNote();
}

function dropRetainedChat(channelId: string): void {
  const count = messages[channelId]?.length ?? 0;
  retainedCount -= count;
  evictedCount += count;
  delete messages[channelId];
  delete messageIndices[channelId];
  unorderedChats.delete(channelId);
  retainedChats.delete(channelId);
  trimmedNewer.delete(channelId);
  delete historyOf[channelId];
  for (const requestId of Object.keys(pendingHistory)) if (pendingHistory[requestId] === channelId) delete pendingHistory[requestId];
  if (renderedChannel === channelId) {
    rendered.clear();
    dayDividers.clear();
  }
  updateRetentionNote();
}

function enforceRetention(channelId: string, anchorId: string | undefined, older: boolean): void {
  const list = orderedMessages(channelId);
  if (list.length > CHAT_MESSAGE_LIMIT) {
    const index = anchorId ? messageIndices[channelId]?.get(anchorId) : undefined;
    const { start, end } = retainedRange(list.length, index, older);
    const kept = list.slice(start, end);
    messages[channelId] = kept;
    messageIndices[channelId] = indexMessages(kept);
    retainedCount -= list.length - kept.length;
    evictedCount += list.length - kept.length;
    if (end < list.length) trimmedNewer.add(channelId);
    if (start > 0) {
      // Provider cursors are opaque: restart at the latest page, never skip a removed prefix.
      const state = historyOf[channelId];
      if (state) {
        delete state.cursor;
        state.hasMore = true;
        state.restart = true;
        state.loading = false;
        for (const requestId of Object.keys(pendingHistory)) if (pendingHistory[requestId] === channelId) delete pendingHistory[requestId];
      }
    }
  }
  for (const id of retainedChats) {
    if (retainedCount <= TOTAL_MESSAGE_LIMIT) break;
    if (id !== selected && id !== channelId) dropRetainedChat(id);
  }
  updateRetentionNote();
}

function requestHistory(channelId: string): void {
  const state = (historyOf[channelId] ??= { hasMore: true, loading: false, loaded: false, failed: false });
  if (state.loading || (state.loaded && !state.hasMore)) return;
  const requestId = crypto.randomUUID();
  if (!send({ type: "history:fetch", requestId, chatId: channelId, ...(state.cursor ? { before: state.cursor } : {}) })) return;
  state.loading = true;
  state.restart = false;
  state.failed = false;
  pendingHistory[requestId] = channelId;
  if (channelId === selected) renderMessages("keep");
}

function applyHistory(frame: Extract<ServerFrame, { type: "history" }>): void {
  const channelId = pendingHistory[frame.requestId];
  const state = channelId ? historyOf[channelId] : undefined;
  if (!channelId || !state) return;
  delete pendingHistory[frame.requestId];
  const firstPage = (messages[channelId]?.length ?? 0) === 0;
  mergeMessages(channelId, frame.messages, !firstPage);
  state.loading = false;
  state.loaded = true;
  if (!state.restart) {
    state.cursor = frame.cursor;
    state.hasMore = frame.hasMore && frame.cursor !== undefined;
  }
  scheduleChannels();
  if (channelId !== selected) {
    if (searching) renderMessages("keep");
    return;
  }
  renderMessages(firstPage ? "bottom" : "prepend");
  // A short conversation never scrolls, so the scroll trigger would never fire: keep filling the view.
  if (state.hasMore && frame.messages.length > 0) historyFill.add(channelId);
  reportRead();
}

function upsertMessage(message: Message, fresh: boolean): void {
  const mine = isMine(message);
  if (mine && message.channelId === selected && !searching) scrollToLatest();
  if (trimmedNewer.has(message.channelId) && !messageIndices[message.channelId]?.has(message.messageId)) {
    // Keep a contiguous historical window. Unseen live traffic is fetched when returning
    // to latest, rather than splicing a distant new tail onto an old history page.
    if (fresh && message.channelId === selected) unseenBelow += 1;
    evictedCount += 1;
    updateRetentionNote();
    updateJump();
    return;
  }
  mergeMessages(message.channelId, [message]);
  if (message.channelId !== selected || searching) {
    if (searching) renderMessages("keep");
    return;
  }
  const nearBottom = pendingAnchor === "bottom" || (burstNearBottom ??= messageList.scrollHeight - messageList.scrollTop - messageList.clientHeight < 80);
  // Your own message always jumps into view, even when you were reading older history.
  renderMessages(nearBottom || mine ? "bottom" : "keep");
  if (fresh && !mine && !nearBottom) unseenBelow += 1;
  reportRead();
}

/**
 * Tells the server (and through it LINE) that the open chat is read up to its newest message.
 * Only while the page is visible, debounced, and once per position.
 */
function reportRead(): void {
  clearTimeout(readTimer);
  const chatId = selected;
  readTimer = setTimeout(() => {
    if (!signedIn || searching || !chatId || selected !== chatId || document.visibilityState !== "visible" || trimmedNewer.has(chatId) || !pinnedToBottom) return;
    // A background tab may not have drawn its queued frame yet: never acknowledge unseen DOM.
    if (messageFrame !== undefined) {
      reportRead();
      return;
    }
    const list = orderedMessages(chatId);
    let index = list.length - 1;
    while (index >= 0 && !/^\d{1,24}$/.test(list[index]!.messageId)) index--;
    const newest = list[index];
    if (!newest) return;
    const node = rendered.get(newest.messageId)?.node;
    if (!node) return;
    const id = BigInt(newest.messageId);
    const known = reportedRead[chatId];
    if (known !== undefined && id <= known) return;
    const viewport = messageList.getBoundingClientRect();
    const rect = node.getBoundingClientRect();
    if (rect.top >= viewport.bottom || rect.bottom <= viewport.top) return;
    if (send({ type: "chat:read", chatId, messageId: newest.messageId })) {
      reportedRead[chatId] = id;
      notifier.clear(chatId);
      // What was just reported as read is no longer unread, whether it arrived while hidden or not.
      if (unread[chatId]) {
        delete unread[chatId];
        renderChannels();
      }
    }
  }, 400);
}

async function handle(frame: ServerFrame): Promise<void> {
  if (halted && frame.type !== "hello") return;
  switch (frame.type) {
    case "hello":
      halted = !notice.hello(frame);
      offline.hidden = true;
      if (halted) return;
      closeAdminToken();
      // The server replays the full snapshot after every (re)connect.
      channels = [];
      orderedFriends = undefined;
      channelsById.clear();
      channelOrderDirty = false;
      readPositions = {};
      unreadFrom = undefined;
      messages = {};
      cancelMessageRender();
      clearTimeout(readTimer);
      searchWindow.clear();
      renderedSearchQuery = undefined;
      renderedSearchHits = [];
      messageDays = new WeakMap();
      messageReadIds = new WeakMap();
      searchText = new WeakMap();
      channelSearchNames = new WeakMap();
      messageIndices = {};
      unorderedChats.clear();
      unread = {};
      opened = new Set();
      liveCounted = new Set();
      historyOf = {};
      pendingHistory = {};
      reportedRead = {};
      resetRetention();
      rendered.clear();
      dayDividers.clear();
      messageList.replaceChildren();
      searchCount.textContent = "";
      unseenBelow = 0;
      pinnedToBottom = true;
      return;
    case "update:available":
      notice.available(frame);
      return;
    case "auth:state":
      applyAuthState(frame.state);
      return;
    case "auth:qr":
      await QRCode.toCanvas(canvas, frame.url, { width: 256, margin: 2 });
      qrBox.hidden = false;
      status.textContent = "請用次要帳號掃描 QR code。";
      return;
    case "auth:pin":
      pin.textContent = `請在手機確認 PIN：${frame.code}`;
      pin.hidden = false;
      return;
    case "auth:ready":
      if (myUserId !== frame.profile.userId) closeAdminToken();
      myUserId = frame.profile.userId;
      enterChat(frame.profile);
      return;
    case "channels":
      channels = frame.channels;
      orderedFriends = undefined;
      channelOrderDirty = true;
      channelsById.clear();
      for (const channel of channels) {
        channelsById.set(channel.channelId, channel);
        applyUnread(channel);
      }
      if (selected && !channelsById.has(selected)) {
        closeAdminToken();
        selected = undefined;
        composer.setChannel(undefined);
      }
      renderChannels();
      renderMessages("keep");
      // After a reconnect the snapshot replaces local state; refill the open conversation.
      if (selected && !historyOf[selected]?.loaded) requestHistory(selected);
      return;
    case "channel": {
      // Update data and unread state now; activity ordering joins the next channel render.
      const previous = channelsById.get(frame.channel.channelId);
      // Group activity does not change the alphabetical friend list.
      if (previous?.kind === "user" || frame.channel.kind === "user") orderedFriends = undefined;
      const index = previous ? channels.indexOf(previous) : -1;
      if (index < 0) channels.push(frame.channel);
      else channels[index] = frame.channel;
      channelsById.set(frame.channel.channelId, frame.channel);
      channelOrderDirty ||= !previous || previous.name !== frame.channel.name
        || (previous.lastMessageAt ?? 0) !== (frame.channel.lastMessageAt ?? 0);
      applyUnread(frame.channel);
      scheduleChannels();
      return;
    }
    case "chat:admin-token":
      if (!adminTokenDialog.open || !adminTokenPending || frame.requestId !== adminTokenPending.requestId ||
          frame.chatId !== adminTokenPending.chatId || frame.chatId !== adminTokenChat || frame.chatId !== selected) return;
      clearAdminToken();
      adminTokenValue.value = frame.token;
      adminTokenCopy.disabled = false;
      adminTokenStatus.textContent = "權杖已讀取；成功使用一次後會立即輪替。";
      return;
    case "chat:admin-token:changed":
      if (adminTokenDialog.open && frame.chatId === adminTokenChat) requestAdminToken();
      return;
    case "chat:membership": {
      const chatId = pendingMembership[frame.requestId];
      delete pendingMembership[frame.requestId];
      if (chatId !== frame.chatId || !channelsById.has(chatId)) return;
      memberships[chatId] = { ...(frame.role ? { role: frame.role } : {}), at: Date.now() };
      // The same id this account's OpenChat sends come back with: lets "mine" be known before the first send.
      if (channelsById.get(chatId)?.kind === "square") mySquareSenders[chatId] = frame.memberId;
      return;
    }
    case "chat:member:removed":
      if (signedIn && frame.chatId === selected) channelMeta.textContent = frame.block ? "已踢出並封鎖該成員。" : "已踢出該成員。";
      return;
    case "chat:message:deleted":
      if (signedIn && frame.chatId === selected) channelMeta.textContent = "已刪除該訊息。";
      return;
    case "chat:checked":
      // Read on the phone: whatever this page counted for that chat is read now.
      delete unread[frame.chatId];
      liveCounted.delete(frame.chatId);
      notifier.clear(frame.chatId);
      scheduleChannels();
      return;
    case "message":
    case "message:edit": {
      const { message } = frame;
      upsertMessage(message, frame.type === "message");
      // A new message counts as unread unless the reader is looking at that chat right now.
      if (frame.type === "message" && !isMine(message) && (message.channelId !== selected || document.visibilityState !== "visible")) {
        unread[message.channelId] = (unread[message.channelId] ?? 0) + 1;
        liveCounted.add(message.channelId);
        notifier.notify(message, channelsById.get(message.channelId)?.name ?? "", previewOf);
      }
      scheduleChannels();
      return;
    }
    case "message:unsend": {
      const list = messages[frame.chatId] ?? [];
      const index = messageIndices[frame.chatId]?.get(frame.messageId);
      if (index === undefined) return;
      // Keep who sent it and when; the content is gone.
      const { text: _text, mediaId: _media, replyTo: _reply, mentions: _mentions, card: _card, editedAt: _edited, decryptFailed: _unreadable, reactions: _reactions, ...kept } = list[index]!;
      list[index] = { ...kept, unsent: true };
      if (frame.chatId === selected || searching) renderMessages("keep");
      return;
    }
    case "message:reactions": {
      const list = messages[frame.chatId] ?? [];
      const index = messageIndices[frame.chatId]?.get(frame.messageId);
      if (index === undefined || list[index]!.unsent) return;
      const previousMessage = list[index]!;
      const { reactions: _old, ...rest } = list[index]!;
      // Reaction changes only touch the chips: do not interrupt a playing media body.
      list[index] = frame.reactions ? { ...rest, reactions: frame.reactions } : rest;
      const entry = frame.chatId === selected ? rendered.get(frame.messageId) : undefined;
      if (entry && !searching && entry.message === previousMessage) {
        entry.node.querySelector(".reactions")?.remove();
        entry.message = list[index]!;
        if (frame.reactions) entry.node.querySelector(".message-main")?.append(reactionsNode(entry.message, frame.reactions));
      }
      // Search omits reaction/read chips; retain their state without rescanning cached messages.
      if (!searching && frame.chatId === selected) renderMessages("keep");
      return;
    }
    case "messages":
      // Connect-time snapshot: old news, so it never counts as unread.
      mergeMessages(frame.chatId, frame.messages);
      if (frame.chatId === selected || searching) renderMessages("keep");
      scheduleChannels();
      return;
    case "history":
      applyHistory(frame);
      return;
    case "read": {
      const known = (readPositions[frame.chatId] ??= {});
      let changed = false;
      for (const position of frame.positions) {
        const id = BigInt(position.messageId);
        if (!(position.readerId in known) || id > known[position.readerId]!) {
          known[position.readerId] = id;
          sortedReadPositions.delete(known);
          changed = true;
        }
      }
      if (changed && !searching && frame.chatId === selected) renderMessages("keep");
      return;
    }
    case "sent": {
      const index = selected ? messageIndices[selected]?.get(frame.messageId) : undefined;
      const echo = selected && index !== undefined ? messages[selected]?.[index] : undefined;
      if (echo?.channelKind === "square") mySquareSenders[echo.channelId] = echo.senderId;
      if (composer.handleSent(frame.requestId)) scrollToLatest();
      return;
    }
    case "stickers":
      composer.handleStickers(frame.requestId, frame.packages);
      return;
    case "pong":
      clearTimeout(pongTimer);
      return;
    case "status":
      listenState.textContent = LISTEN_LABEL[frame.state];
      listenState.dataset.state = frame.state;
      return;
    case "error": {
      logoutButton.disabled = false;
      if (frame.requestId?.startsWith("admin-token-")) {
        if (frame.requestId === adminTokenPending?.requestId) {
          clearAdminToken();
          adminTokenStatus.textContent = "無法讀取權杖，請確認聊天室與連線狀態後重新讀取。";
        }
        return;
      }
      if (frame.requestId && pendingMembership[frame.requestId]) {
        // A background lookup: the menu simply offers no member actions until a later answer arrives.
        delete pendingMembership[frame.requestId];
        return;
      }
      const channelId = frame.requestId ? pendingHistory[frame.requestId] : undefined;
      if (frame.requestId && channelId) {
        delete pendingHistory[frame.requestId];
        const state = historyOf[channelId];
        if (state) {
          state.loading = false;
          state.failed = true;
        }
        if (channelId === selected) renderMessages("keep");
        return;
      }
      if (composer.handleError(frame.requestId, frame.message)) return;
      if (signedIn) channelMeta.textContent = frame.message;
      else status.textContent = frame.message;
      return;
    }
  }
}

// The browser cookie that authorizes the socket is new for every service process, so a tab that
// outlives a restart (an update!) is refused for good. After a few refusals, reload the page if
// the service itself answers; once per half minute, so a service that is truly down is not looped on.
let refusedConnects = 0;
async function recoverStalePage(): Promise<void> {
  const last = Number(sessionStorage.getItem("linejs-recover") ?? 0);
  if (Date.now() - last < 30_000) return;
  try {
    if ((await fetch("/", { cache: "no-store" })).ok) {
      sessionStorage.setItem("linejs-recover", String(Date.now()));
      location.reload();
    }
  } catch {
    // The service is down: keep retrying the socket.
  }
}

// A socket that stops answering pings (a laptop that slept, a dropped network) is abandoned
// without waiting for the browser to notice the dead TCP connection, which can take minutes.
const PING_INTERVAL_MS = 30_000;
const PONG_TIMEOUT_MS = 10_000;
let pongTimer: ReturnType<typeof setTimeout> | undefined;
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
// Gives up on the current socket as if it had closed; set by connect().
let abandon: (() => void) | undefined;

function connect(): void {
  const self = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`);
  socket = self;
  let opened = false;
  let openedAt = 0;
  // Why the socket ended, for the console: the browser's close code/reason, or our own heartbeat giving up.
  const closed = (cause: string): void => {
    // Already replaced (the heartbeat gave up on it): the late close event changes nothing.
    if (socket !== self) return;
    socket = undefined;
    abandon = undefined;
    closeAdminToken();
    adminTokenToggle.disabled = true;
    clearTimeout(pongTimer);
    console.info("LINE.js 連線中斷", {
      at: new Date().toISOString(),
      cause,
      connectedForSeconds: opened ? Math.round((Date.now() - openedAt) / 1000) : 0,
      visibility: document.visibilityState,
      hiddenForSeconds: hiddenSince === undefined ? 0 : Math.round((Date.now() - hiddenSince) / 1000),
      online: navigator.onLine,
    });
    clearSecrets();
    composer.setConnected(false);
    offline.hidden = false;
    if (signedIn) listenState.textContent = "與本機服務斷線，重新連線中…";
    else showLogin("無法連線至本機服務，正在重新連線…", false);
    if (!opened && ++refusedConnects >= 3) void recoverStalePage();
    reconnectTimer = setTimeout(connect, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 2, 10_000);
  };
  abandon = () => {
    closed(`no pong within ${PONG_TIMEOUT_MS / 1000}s`);
    self.close();
  };
  self.addEventListener("open", () => {
    opened = true;
    openedAt = Date.now();
    refusedConnects = 0;
    reconnectDelay = 1000;
    composer.setConnected(true);
  });
  self.addEventListener("message", (event) => {
    if (socket !== self) return;
    try {
      void handle(JSON.parse(String(event.data)) as ServerFrame);
    } catch {
      status.textContent = "收到無法解析的伺服器資料。";
    }
  });
  self.addEventListener("close", (event) => closed(`close code=${event.code}${event.reason ? ` reason=${event.reason.slice(0, 100)}` : ""} clean=${event.wasClean}`));
}

function heartbeat(): void {
  if (!send({ type: "ping" })) return;
  clearTimeout(pongTimer);
  pongTimer = setTimeout(() => abandon?.(), PONG_TIMEOUT_MS);
}

// Background tabs get their timers throttled or frozen, so the regular ping may not have run for a
// while: coming back, check the connection at once, and stop waiting out a reconnect backoff.
let hiddenSince: number | undefined = document.visibilityState === "hidden" ? Date.now() : undefined;
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") {
    hiddenSince = Date.now();
    return;
  }
  hiddenSince = undefined;
  if (socket) heartbeat();
  else {
    clearTimeout(reconnectTimer);
    reconnectDelay = 1000;
    connect();
  }
});

start.addEventListener("click", () => {
  if (authState !== "idle" && authState !== "error") return;
  clearSecrets();
  start.disabled = true;
  status.textContent = "正在產生 QR code…";
  send({ type: "auth:start" });
});

filter.addEventListener("input", scheduleChannels);

function switchTab(next: "chats" | "friends"): void {
  if (tab === next) return;
  tab = next;
  filter.value = "";
  renderChannels();
}
tabChats.addEventListener("click", () => switchTab("chats"));
tabFriends.addEventListener("click", () => switchTab("friends"));
for (const button of [tabChats, tabFriends]) {
  button.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const next = tab === "chats" ? "friends" : "chats";
    switchTab(next);
    (next === "chats" ? tabChats : tabFriends).focus();
  });
}

logoutButton.addEventListener("click", async () => {
  const confirmed = await confirmDialog({
    title: "登出 LINE",
    message: "登出後會清除本機登入資料與快取，並登出此裝置；下次使用需要重新掃描 QR code。",
    confirmLabel: "登出",
    danger: true,
  });
  if (!confirmed) return;
  closeAdminToken();
  logoutButton.disabled = true;
  send({ type: "auth:logout" });
});

function openChat(id: string): void {
  if (!signedIn) return;
  if (searching) closeSearch();
  if (id !== selected) {
    closeAdminToken();
    if (selected) {
      for (const requestId of Object.keys(pendingHistory)) if (pendingHistory[requestId] === selected) delete pendingHistory[requestId];
      const previous = historyOf[selected];
      if (previous) previous.loading = false;
    }
    if (selected && trimmedNewer.has(selected)) dropRetainedChat(selected);
    const list = orderedMessages(id);
    const count = unread[id] ?? 0;
    unreadFrom = count > 0 && count <= list.length ? { channelId: id, messageId: list[list.length - count]!.messageId, count } : undefined;
  }
  selected = id;
  retainedChats.delete(id);
  if (messages[id]) retainedChats.add(id);
  updateRetentionNote();
  setDrawer(false);
  delete unread[id];
  opened.add(id);
  composer.setChannel(id);
  renderChannels();
  drawMessages();
  if (!historyOf[id]?.loaded) requestHistory(id);
  requestMembership(id);
  reportRead();
}

/** The chat of the channel-list row an event happened in. */
function chatAt(target: EventTarget | null): string | undefined {
  return (target as Element | null)?.closest<HTMLElement>("li")?.dataset.channelId;
}
channelList.addEventListener("click", (event) => {
  const id = chatAt(event.target);
  if (id) openChat(id);
});
channelList.addEventListener("keydown", (event) => {
  const current = (event.target as Element).closest<HTMLLIElement>("li");
  const id = current?.dataset.channelId;
  if (!current || !id) return;
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    openChat(id);
    return;
  }
  // Listbox keys: move between rows without opening them; Enter opens.
  const target = event.key === "ArrowDown" ? current.nextElementSibling
    : event.key === "ArrowUp" ? current.previousElementSibling
    : event.key === "Home" ? channelList.firstElementChild
    : event.key === "End" ? channelList.lastElementChild : undefined;
  if (event.key === "ArrowUp" && !current.previousElementSibling) {
    event.preventDefault();
    filter.focus();
  } else if (target instanceof HTMLLIElement) {
    event.preventDefault();
    target.focus();
  }
});
// From the filter, ↓ goes into the list it narrows.
filter.addEventListener("keydown", (event) => {
  if (event.key !== "ArrowDown") return;
  const first = channelList.querySelector<HTMLLIElement>("li");
  if (!first) return;
  event.preventDefault();
  first.focus();
});

messageList.addEventListener("scroll", () => {
  pinnedToBottom = messageList.scrollHeight - messageList.scrollTop - messageList.clientHeight < 80;
  updateJump();
  if (!searching && pinnedToBottom) reportRead();
  const state = selected ? historyOf[selected] : undefined;
  // Near the top: load the next older page, unless the last attempt failed (then the user retries explicitly).
  if (!searching && selected && state?.loaded && state.hasMore && !state.loading && !state.failed && messageList.scrollTop < 80) requestHistory(selected);
});

document.addEventListener("visibilitychange", () => {
  reportRead();
  // Reads done elsewhere (the phone) only show up in LINE's counts: refresh them when the page comes back.
  if (document.visibilityState === "visible" && Date.now() - lastChannelRefresh > 60_000 && send({ type: "channels:refresh" })) lastChannelRefresh = Date.now();
});
// Right-click belongs to the app (message menu); the browser's own menu is locked everywhere
// except in text fields, where it is still needed for paste. This is convenience, not security.
document.addEventListener("contextmenu", (event) => {
  if ((event.target as Element | null)?.closest("input, textarea, [contenteditable]")) return;
  event.preventDefault();
});
registerServiceWorker();
setInterval(heartbeat, PING_INTERVAL_MS);
window.addEventListener("pagehide", clearSecrets);
window.addEventListener("pagehide", closeAdminToken);
connect();

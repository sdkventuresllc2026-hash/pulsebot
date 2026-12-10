/**
 * Latest board only (Danny 2026-12-09, every sales board 12/10). When Pulse posts a sales board picture in a chat, it
 * deletes its own previous picture of the same kind in that chat (market today, master week, ...), so each chat holds
 * only the newest of each. Message ids live in live-boards.json on the data volume, so it survives a restart. Only a
 * message Pulse wrote that is that same board is ever deleted; a failed delete (already gone, no permission) is ignored.
 */
const fs = require('fs');
const { dataPath } = require('./paths');

const OLD_TITLE = '🏆 All Markets · Today'; // the text master board before 12/9; counts as the master today picture
const LIVE_FILE = 'sales-daily-all.png'; // master today
const FILE = () => dataPath('live-boards.json');

/** Picture file name for a board: sales-<period>-<all|crew>.png. */
const boardFile = (period, scope) => `sales-${period}-${scope === 'master' ? 'all' : 'crew'}.png`;

function loadIds() {
  try { return JSON.parse(fs.readFileSync(FILE(), 'utf8')); } catch { return {}; }
}
function saveIds(ids) {
  // Write then rename, so a crash mid write never leaves an empty file.
  try { fs.writeFileSync(`${FILE()}.tmp`, JSON.stringify(ids)); fs.renameSync(`${FILE()}.tmp`, FILE()); } catch (err) { console.error('[live board] save failed:', err.message || err); }
}

/** Which board a message is (its picture file name), or null. Only messages Pulse wrote count. */
function boardOf(message, botId) {
  if (!message || !botId || message.author?.id !== botId) return null;
  const file = [...(message.attachments?.values?.() || [])].map((a) => a.name).find((n) => /^sales-[a-z]+-(all|crew)\.png$/.test(n || ''));
  if (file) return file;
  return message.embeds?.[0]?.title?.startsWith(OLD_TITLE) ? LIVE_FILE : null;
}
const isLiveBoard = (message, botId) => boardOf(message, botId) !== null;

/**
 * Call right after a new board is sent. Deletes Pulse's previous board of the same kind in the channel, then remembers
 * the new one. `file` names the kind when the board went out as the text card (the picture failed), so it is cleaned up too.
 */
async function replaceLiveBoard(channel, sent, botId, store = { load: loadIds, save: saveIds }, file = null) {
  file = channel && sent?.author?.id === botId ? boardOf(sent, botId) || file : null;
  if (!file) return false;
  const key = `${channel.id}:${file}`;
  const ids = store.load();
  const prev = ids[key] || (file === LIVE_FILE ? ids[channel.id] : null); // plain channel id = the 12/9 master today record
  let deleted = false;
  if (prev && prev !== sent.id) {
    const old = await channel.messages.fetch(prev).catch(() => null);
    // The id came from this same key, so it is Pulse's board of this kind (picture or text card); still never a person's message.
    if (old && old.author?.id === botId) deleted = await old.delete().then(() => true, () => false);
  }
  const next = { ...store.load(), [key]: sent.id };
  if (file === LIVE_FILE) delete next[channel.id];
  store.save(next);
  return deleted;
}

module.exports = { LIVE_FILE, boardFile, isLiveBoard, replaceLiveBoard };

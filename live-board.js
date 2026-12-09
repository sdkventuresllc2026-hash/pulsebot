/**
 * Latest live board only (Danny 2026-12-09). When Pulse posts a new "All Markets · Today" board in a chat, it deletes
 * its own previous one in that chat, so each chat holds only the newest. The last board message id per channel lives in
 * live-boards.json on the data volume, so it survives a restart. Only a message Pulse wrote whose card is that board is
 * ever deleted; a failed delete (already gone, no permission) is ignored.
 */
const fs = require('fs');
const { dataPath } = require('./paths');

const LIVE_TITLE = '🏆 All Markets · Today';
const FILE = () => dataPath('live-boards.json');

function loadIds() {
  try { return JSON.parse(fs.readFileSync(FILE(), 'utf8')); } catch { return {}; }
}
function saveIds(ids) {
  // Write then rename, so a crash mid write never leaves an empty file.
  try { fs.writeFileSync(`${FILE()}.tmp`, JSON.stringify(ids)); fs.renameSync(`${FILE()}.tmp`, FILE()); } catch (err) { console.error('[live board] save failed:', err.message || err); }
}

/** True only for a message Pulse wrote whose card is the All Markets today board. */
function isLiveBoard(message, botId) {
  return Boolean(message && botId && message.author?.id === botId && message.embeds?.[0]?.title?.startsWith(LIVE_TITLE));
}

/** Call right after a new board is sent. Deletes Pulse's previous board in the channel, then remembers the new one. */
async function replaceLiveBoard(channel, sent, botId, store = { load: loadIds, save: saveIds }) {
  if (!channel || !isLiveBoard(sent, botId)) return false;
  const ids = store.load();
  const prev = ids[channel.id];
  let deleted = false;
  if (prev && prev !== sent.id) {
    const old = await channel.messages.fetch(prev).catch(() => null);
    if (isLiveBoard(old, botId)) deleted = await old.delete().then(() => true, () => false);
  }
  store.save({ ...store.load(), [channel.id]: sent.id });
  return deleted;
}

module.exports = { LIVE_TITLE, isLiveBoard, replaceLiveBoard };

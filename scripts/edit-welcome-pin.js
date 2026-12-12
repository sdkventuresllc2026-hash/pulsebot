/**
 * Edits the pinned "Set my name" message in #welcome in place to the standard's welcome (STANDARD 3.6, Danny 12/12):
 * the welcome card picture, the one line under it, and the Set my name button. No embed, so no gold side bar.
 * The button keeps its id (pulse:setname), so it works the same. Nothing is posted, deleted or re-pinned.
 *
 *   node scripts/edit-welcome-pin.js            # dry run: prints the message today and what it becomes, changes nothing
 *   node scripts/edit-welcome-pin.js --apply    # edits it (Danny's yes first)
 *
 * The card is drawn by the OS card route. If that fails, the message becomes the text version of the same welcome.
 */
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { Client, GatewayIntentBits, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
const { WELCOME_TEXT, withCard } = require('../discord-boards');
const { fetchBoardCard } = require('../fiberSalesOsClient');

const APPLY = process.argv.includes('--apply');
const SET_NAME_ID = 'pulse:setname';
const CHANNEL = process.env.NAME_PROMPT_CHANNEL || 'welcome';
const PREVIEW = path.join(require('os').tmpdir(), 'welcome-card-preview.png');

const describe = (m) => [
  `  text: ${m.content ? JSON.stringify(m.content) : '(none)'}`,
  ...(m.embeds || []).map((e) => `  embed: title ${JSON.stringify(e.title || '')}, text ${JSON.stringify(e.description || '')}, side bar ${e.color == null ? 'none' : `#${e.color.toString(16).padStart(6, '0')}`}`),
  `  pictures: ${(m.files || [...(m.attachments?.values?.() || [])]).map((a) => a.name).join(', ') || '(none)'}`,
  `  buttons: ${(m.components || []).flatMap((r) => (r.components || []).map((c) => `"${c.label ?? c.data?.label}" (${c.customId ?? c.data?.custom_id})`)).join(', ') || '(none)'}`,
].join('\n');

(async () => {
  const client = new Client({ intents: [GatewayIntentBits.Guilds] });
  const ready = new Promise((r) => { client.once('clientReady', r); client.once('ready', r); });
  await client.login(process.env.DISCORD_TOKEN);
  await ready;
  try {
    const guild = await client.guilds.fetch(process.env.GUILD_ID);
    await guild.channels.fetch();
    const channel = guild.channels.cache.find((c) => c.name === CHANNEL && c.isTextBased?.());
    if (!channel) throw new Error(`No #${CHANNEL} channel found.`);
    const pins = await channel.messages.fetchPinned();
    const ours = [...pins.values()].filter((m) => m.author.id === client.user.id && m.components?.some((r) => r.components?.some((c) => c.customId === SET_NAME_ID)));
    if (ours.length !== 1) throw new Error(`Expected 1 pinned Pulse message with the Set my name button in #${channel.name}, found ${ours.length}. Nothing changed.`);
    const msg = ours[0];

    const row = new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(SET_NAME_ID).setLabel('Set my name').setStyle(ButtonStyle.Primary));
    const png = await fetchBoardCard({ kind: 'welcome' });
    if (png) fs.writeFileSync(PREVIEW, png);
    // Same layout as every board post: the card with the line under it, or the text welcome when the card cannot draw.
    const next = withCard({ content: WELCOME_TEXT, cardContent: WELCOME_TEXT.split('\n').at(-1) }, png);
    const after = { content: next.content, embeds: [], components: [row], files: next.files || [], attachments: [] };

    console.log(`#${channel.name}, pinned message ${msg.id} (${msg.url})\n`);
    console.log(`Today:\n${describe(msg)}\n`);
    console.log(`After the edit:\n${describe(after)}${png ? `\n  picture preview saved: ${PREVIEW}` : '\n  (the card did not draw, so this is the text welcome)'}\n`);
    if (!APPLY) { console.log('Dry run. Nothing changed. Run with --apply to edit it.'); return; }
    await msg.edit({ ...after, allowedMentions: { parse: [] } });
    console.log('Edited in place. Still pinned, same button.');
  } finally {
    await client.destroy();
  }
})().catch((e) => { console.error('FAILED:', e.message || e); process.exit(1); });

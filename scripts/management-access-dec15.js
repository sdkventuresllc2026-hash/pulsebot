/**
 * Danny 2026-12-15: #management access for the 5G recruiting post.
 *  Add (channel access only, no Manager role): Maneva Tanambelo, James Hull, Jayden Clark, Isaac Greene, Jadin Kent.
 *  Remove (#management access + Manager role): Ethan Palmer, Cody Sutherland (not active managers in the OS), Anthony Mucciolo (Danny, later 12/15).
 * Dry run by default. `node scripts/management-access-dec15.js --apply` writes, plus a rollback record
 * discord-rollback-management-dec15.json.
 */
require('dotenv').config();
const fs = require('node:fs');
const path = require('node:path');
const { Client, GatewayIntentBits } = require('discord.js');

const APPLY = process.argv.includes('--apply');
const ADD = {
  '1515425011270156342': 'Maneva Tanambelo',
  '700179279937273997': 'James Hull',
  '1515843952241147955': 'Jayden Clark',
  '1556100521838911502': 'Isaac Greene',
  '675252728905334809': 'Jadin Kent',
};
const REMOVE = { '1513581317759963384': 'Ethan Palmer', '675165348642947112': 'Cody Sutherland', '759604999297695745': 'Anthony Mucciolo' };
const ALLOW = { ViewChannel: true, SendMessages: true, ReadMessageHistory: true, AddReactions: true, EmbedLinks: true, AttachFiles: true };

(async () => {
  const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers] });
  await client.login(process.env.DISCORD_TOKEN);
  await new Promise((r) => client.once('clientReady', r));
  const guild = await client.guilds.fetch(process.env.GUILD_ID);
  await guild.members.fetch();
  await guild.channels.fetch();
  const ch = guild.channels.cache.find((c) => c.name === 'management' && c.isTextBased?.());
  const role = guild.roles.cache.find((r) => r.name === 'Manager');
  if (!ch || !role) throw new Error('missing #management or Manager role');
  const rollback = { channelId: ch.id, roleId: role.id, removedOverwrites: [], removedRoleFrom: [], addedOverwrites: [] };

  for (const [id, name] of Object.entries(ADD)) {
    const m = guild.members.cache.get(id);
    if (!m) { console.log(`SKIP add ${name}: not in server`); continue; }
    if (ch.permissionOverwrites.cache.get(id)?.allow.has('ViewChannel')) { console.log(`already in: ${name}`); continue; }
    console.log(`${APPLY ? 'ADD' : 'would add'} #management: ${m.displayName}`);
    if (APPLY) { await ch.permissionOverwrites.edit(id, ALLOW, { reason: 'Danny 12/15: 5G recruiting post' }); rollback.addedOverwrites.push(id); }
  }
  for (const [id, name] of Object.entries(REMOVE)) {
    const m = guild.members.cache.get(id);
    const ow = ch.permissionOverwrites.cache.get(id);
    if (ow) {
      console.log(`${APPLY ? 'REMOVE' : 'would remove'} #management: ${m?.displayName ?? name}`);
      if (APPLY) { rollback.removedOverwrites.push({ id, allow: ow.allow.toArray(), deny: ow.deny.toArray() }); await ow.delete('Danny 12/15: not an active manager'); }
    }
    if (m?.roles.cache.has(role.id)) {
      console.log(`${APPLY ? 'REMOVE' : 'would remove'} Manager role: ${m.displayName}`);
      if (APPLY) { rollback.removedRoleFrom.push(id); await m.roles.remove(role, 'Danny 12/15: not an active manager'); }
    }
  }
  if (APPLY) fs.writeFileSync(path.resolve(__dirname, '..', 'discord-rollback-management-dec15.json'), JSON.stringify(rollback, null, 2));
  console.log(APPLY ? 'APPLIED' : 'DRY RUN, nothing changed. Add --apply.');
  client.destroy();
})().catch((e) => { console.error(e); process.exit(1); });

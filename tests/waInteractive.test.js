import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "crypto";
import { hmacSign, aesEncryptGCM, proto } from "@whiskeysockets/baileys";
import { buildButtonsContent, buttonsNodes, readButtonReply, sendPoll, readPollVote, _polls } from "../services/waInteractive.js";

test("buttons: quick replies, link and the biz node", () => {
  const c = buildButtonsContent({ title: "T", body: "B", footer: "F", buttons: [{ id: "a", text: "A" }, { url: "https://x.y", text: "Site" }] });
  const [q, u] = c.interactiveMessage.nativeFlowMessage.buttons;
  assert.equal(q.name, "quick_reply");
  assert.deepEqual(JSON.parse(q.buttonParamsJson), { display_text: "A", id: "a" });
  assert.equal(u.name, "cta_url");
  assert.equal(JSON.parse(u.buttonParamsJson).url, "https://x.y");
  assert.equal(c.interactiveMessage.header.title, "T");
  assert.equal(buttonsNodes("123@s.whatsapp.net").length, 2); // biz + bot in private chats
  assert.equal(buttonsNodes("123-456@g.us").length, 1);       // biz only in groups
  assert.equal(buttonsNodes("1@g.us")[0].content[0].content[0].attrs.name, "mixed");
});

test("button replies in the new and old formats", () => {
  assert.deepEqual(readButtonReply({ interactiveResponseMessage: { body: { text: "A" }, nativeFlowResponseMessage: { name: "quick_reply", paramsJson: '{"id":"a"}' } } }), { id: "a", text: "A" });
  assert.deepEqual(readButtonReply({ templateButtonReplyMessage: { selectedId: "b", selectedDisplayText: "B" } }), { id: "b", text: "B" });
  assert.deepEqual(readButtonReply({ buttonsResponseMessage: { selectedButtonId: "c", selectedDisplayText: "C" } }), { id: "c", text: "C" });
  assert.equal(readButtonReply({ conversation: "hi" }), null);
});

// the same encryption the voter's phone does, so the decrypt path is tested end to end
function encryptVote(selected, { secret, creator, pollId, voter }) {
  const sign = Buffer.concat([Buffer.from(pollId), Buffer.from(creator), Buffer.from(voter), Buffer.from("Poll Vote"), new Uint8Array([1])]);
  const key0 = hmacSign(secret, new Uint8Array(32), "sha256");
  const decKey = hmacSign(sign, key0, "sha256");
  const iv = randomBytes(12);
  const plain = proto.Message.PollVoteMessage.encode({ selectedOptions: selected.map(o => createHash("sha256").update(Buffer.from(o)).digest()) }).finish();
  const enc = aesEncryptGCM(plain, decKey, iv, Buffer.from(`${pollId}\u0000${voter}`));
  return { encPayload: enc, encIv: iv };
}

test("poll votes are decrypted back to the chosen options", async () => {
  _polls.clear();
  const me = "962700000000:12@s.whatsapp.net";
  let sentContent;
  const sock = {
    user: { id: me, lid: "111@lid" },
    sendMessage: async (jid, content) => { sentContent = content; return { key: { id: "POLL1", remoteJid: jid }, message: {} }; }
  };
  await sendPoll(sock, "777@s.whatsapp.net", "Q?", ["One", "Two", "ثلاثة"], { tag: "demo" });
  const secret = sentContent.poll.messageSecret;
  // the voter's phone signs with the LID forms here — the reader must try those too
  const vote = encryptVote(["ثلاثة"], { secret, creator: "111@lid", pollId: "POLL1", voter: "555@lid" });
  const msg = { key: { remoteJid: "777@s.whatsapp.net", remoteJidAlt: "555@lid" }, message: { pollUpdateMessage: { pollCreationMessageKey: { id: "POLL1" }, vote } } };
  const got = readPollVote(sock, msg);
  assert.deepEqual(got.selected, ["ثلاثة"]);
  assert.equal(got.tag, "demo");
  // a vote on a poll we didn't send is ignored
  assert.equal(readPollVote(sock, { key: {}, message: { pollUpdateMessage: { pollCreationMessageKey: { id: "OTHER" }, vote } } }), null);
});

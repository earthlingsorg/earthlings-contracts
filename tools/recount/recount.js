#!/usr/bin/env node
// Independent recount of the founding vote (document 20, part 2, sections 6 and 7).
//
// Anyone can run it without trusting the Earthlings team: it reads only public data -
//   * the chain (any Polygon node that serves historical state): who held a temporary document
//     at the snapshot block, from the contract's Transfer events, checked against balanceOf;
//   * the ballots: from the Snapshot hub (each ballot's signed envelope is fetched from IPFS and
//     its signature is checked here), or from a local JSON file.
// It does not read the KYC service, the platform or any of our logs.
//
// Usage:
//   node recount.js --rpc <url> --contract <address> --proposal <snapshot proposal id>
//                   [--hub https://hub.snapshot.org/graphql] [--ipfs https://snapshot.4everland.link/ipfs/]
//                   [--postponements 0] [--choice-for 1] [--choice-against 2] [--from-block N] [--out recount.json]
//   node recount.js --rpc <url> --contract <address> --ballots ballots.json [...]
//
// Exit code: 0 - complete recount; 2 - incomplete (an envelope could not be fetched or verified,
// or the holder list does not match balanceOf); 1 - error.
"use strict";
const fs = require("fs");
const { ethers } = require("ethers");
const { outcome } = require("./rules20");

const ERC721 = [
  "event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)",
  "function balanceOf(address) view returns (uint256)",
  "function totalSupply() view returns (uint256)",
];

// First block where the contract has code (binary search on eth_getCode; needs historical state).
async function deployBlock(provider, address, head) {
  let lo = 0, hi = head;
  if ((await provider.getCode(address, hi)) === "0x") throw new Error(`no contract at ${address} at block ${hi}`);
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if ((await provider.getCode(address, mid)) === "0x") lo = mid + 1; else hi = mid;
  }
  return lo;
}

// Holders at the snapshot block: Transfer events (mint from 0, burn to 0) up to the block, then each
// holder checked with balanceOf at that block. One document per address (soulbound).
async function holdersAt(provider, contractAddress, { fromBlock, snapshot, chunk = 9000 }) {
  const c = new ethers.Contract(contractAddress, ERC721, provider);
  const bal = new Map();
  for (let start = fromBlock; start <= snapshot; start += chunk) {
    const end = Math.min(start + chunk - 1, snapshot);
    for (const l of await c.queryFilter(c.filters.Transfer(), start, end)) {
      const [from, to] = l.args;
      if (from !== ethers.ZeroAddress) bal.set(from.toLowerCase(), (bal.get(from.toLowerCase()) || 0) - 1);
      if (to !== ethers.ZeroAddress) bal.set(to.toLowerCase(), (bal.get(to.toLowerCase()) || 0) + 1);
    }
  }
  const holders = new Set([...bal].filter(([, v]) => v > 0).map(([a]) => a));
  const mismatches = [];
  for (const a of holders) {
    const b = await c.balanceOf(a, { blockTag: snapshot });
    if (b !== 1n) mismatches.push({ address: a, balanceOf: b.toString() });
  }
  const supply = await c.totalSupply({ blockTag: snapshot });
  if (supply !== BigInt(holders.size)) mismatches.push({ totalSupply: supply.toString(), holders_from_events: holders.size });
  return { holders, mismatches };
}

// Snapshot hub: the proposal, every vote (paged by time), and each vote's signed envelope from IPFS.
async function loadFromHub({ hub, ipfs, proposalId, fetchImpl = fetch }) {
  const gql = async (query, variables) => {
    const r = await fetchImpl(hub, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ query, variables }) });
    if (!r.ok) throw new Error(`hub HTTP ${r.status}`);
    const j = await r.json();
    if (j.errors) throw new Error(`hub: ${JSON.stringify(j.errors).slice(0, 200)}`);
    return j.data;
  };
  const { proposal } = await gql(
    "query($id:String!){proposal(id:$id){id start end snapshot choices type network space{id}}}", { id: proposalId });
  if (!proposal) throw new Error(`proposal ${proposalId} not found on the hub`);
  // Paging by time: from the last second seen, skipping the votes of that second already taken -
  // otherwise a page made of one second would repeat forever and the rest would be lost.
  const votes = [];
  const seen = new Set();
  let since = 0, skip = 0;
  for (;;) {
    const { votes: page } = await gql(
      "query($id:String!,$since:Int!,$skip:Int!){votes(first:1000,skip:$skip,where:{proposal:$id,created_gte:$since},orderBy:\"created\",orderDirection:asc){voter choice created ipfs}}",
      { id: proposalId, since, skip });
    if (page.length === 0) break;
    for (const v of page) if (!seen.has(v.ipfs)) { seen.add(v.ipfs); votes.push(v); }
    since = page[page.length - 1].created;
    skip = votes.filter((v) => v.created === since).length;
  }
  const ballots = [];
  for (const v of votes) {
    let envelope = null, fetchError = null;
    try {
      const r = await fetchImpl(ipfs + v.ipfs);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      envelope = await r.json();
    } catch (e) { fetchError = e.message; }
    ballots.push({ voter: v.voter, choice: v.choice, created: v.created, ipfs: v.ipfs, envelope, fetchError });
  }
  return {
    proposal: { id: proposal.id, start: proposal.start, end: proposal.end, snapshot: Number(proposal.snapshot),
      network: proposal.network, space: proposal.space && proposal.space.id, choices: proposal.choices, type: proposal.type },
    ballots,
  };
}

// Local file: { proposal: {id, start, end, snapshot, network?, space?}, ballots: [{voter, choice, envelope}] }
function loadFromFile(file) {
  const j = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!j.proposal || !Array.isArray(j.ballots)) throw new Error("ballots file must have {proposal, ballots[]}");
  return j;
}

// Each ballot is counted only if: the signed envelope recovers the voter's address; it is for this
// proposal (and space); its choice is the one the hub reports; it was signed inside [start, end];
// the voter held a document at the snapshot block; the choice is "for" or "against". Of several
// ballots of one address the latest counts (as on Snapshot).
function checkBallots({ proposal, ballots, holders, choiceFor, choiceAgainst }) {
  const rejected = {};
  const unverified = [];
  const reject = (why) => { rejected[why] = (rejected[why] || 0) + 1; };
  const latest = new Map();
  for (const b of ballots) {
    if (!b.envelope) { unverified.push({ voter: b.voter, ipfs: b.ipfs, reason: b.fetchError || "no envelope" }); continue; }
    const { sig, data } = b.envelope;
    const types = { ...((data && data.types) || {}) };
    delete types.EIP712Domain;
    let signer;
    try { signer = ethers.verifyTypedData(data.domain, types, data.message, sig); }
    catch (e) { unverified.push({ voter: b.voter, ipfs: b.ipfs, reason: "signature unreadable (contract wallet?): " + e.message.slice(0, 80) }); continue; }
    const m = data.message;
    const voter = String(b.voter).toLowerCase();
    if (signer.toLowerCase() !== voter) { reject("signature_not_by_voter"); continue; }
    if (String(m.proposal).toLowerCase() !== String(proposal.id).toLowerCase()) { reject("other_proposal"); continue; }
    if (proposal.space && m.space !== undefined && m.space !== proposal.space) { reject("other_space"); continue; }
    if (Number(m.choice) !== Number(b.choice)) { reject("choice_differs_from_hub"); continue; }
    const ts = Number(m.timestamp);
    if (!(ts >= Number(proposal.start) && ts <= Number(proposal.end))) { reject("outside_voting_period"); continue; }
    if (!holders.has(voter)) { reject("not_a_holder_at_snapshot"); continue; }
    if (![choiceFor, choiceAgainst].includes(Number(m.choice))) { reject("no_such_choice"); continue; }
    const prev = latest.get(voter);
    if (prev) reject("replaced_by_later_ballot_of_same_address");
    if (!prev || prev.ts <= ts) latest.set(voter, { ts, choice: Number(m.choice) });
  }
  const counted = [...latest.values()];
  return {
    votesFor: counted.filter((x) => x.choice === choiceFor).length,
    votesAgainst: counted.filter((x) => x.choice === choiceAgainst).length,
    counted: counted.length, rejected, unverified,
  };
}

async function recount({ provider, contract, source, postponementsUsed = 0, choiceFor = 1, choiceAgainst = 2, fromBlock, chunk }) {
  const { proposal, ballots } = source;
  const net = await provider.getNetwork();
  if (proposal.network !== undefined && proposal.network !== null && String(proposal.network) !== net.chainId.toString()) {
    throw new Error(`the node is chain ${net.chainId}, the proposal is for network ${proposal.network}`);
  }
  const snapshot = Number(proposal.snapshot);
  const head = await provider.getBlockNumber();
  if (!(snapshot >= 0 && snapshot <= head)) throw new Error(`snapshot block ${proposal.snapshot} is not on this chain yet (head ${head})`);
  const from = fromBlock !== undefined ? fromBlock : await deployBlock(provider, contract, snapshot);
  const { holders, mismatches } = await holdersAt(provider, contract, { fromBlock: from, snapshot, chunk });
  const b = checkBallots({ proposal, ballots, holders, choiceFor, choiceAgainst });
  const res = outcome({ votesFor: b.votesFor, votesAgainst: b.votesAgainst, base: holders.size, postponementsUsed });
  return {
    proposal: proposal.id, chain_id: net.chainId.toString(), contract, snapshot_block: snapshot, scanned_from_block: from,
    holders_at_snapshot: holders.size, holder_check_mismatches: mismatches,
    ballots_total: ballots.length, ballots_counted: b.counted, ballots_rejected: b.rejected,
    ballots_unverified: b.unverified,
    complete: b.unverified.length === 0 && mismatches.length === 0,
    outcome: res,
  };
}

function args(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith("--")) throw new Error(`unexpected argument ${argv[i]}`);
    o[argv[i].slice(2)] = argv[i + 1];
    i++;
  }
  return o;
}

async function main() {
  const a = args(process.argv.slice(2));
  if (!a.rpc || !a.contract || (!a.proposal && !a.ballots)) {
    console.error("usage: node recount.js --rpc <url> --contract <address> (--proposal <id> | --ballots <file>) [--postponements N] [--out file]");
    process.exit(1);
  }
  const provider = new ethers.JsonRpcProvider(a.rpc);
  const source = a.ballots ? loadFromFile(a.ballots) : await loadFromHub({
    hub: a.hub || "https://hub.snapshot.org/graphql", ipfs: a.ipfs || "https://snapshot.4everland.link/ipfs/", proposalId: a.proposal });
  const report = await recount({
    provider, contract: ethers.getAddress(a.contract), source,
    postponementsUsed: Number(a.postponements || 0),
    choiceFor: Number(a["choice-for"] || 1), choiceAgainst: Number(a["choice-against"] || 2),
    fromBlock: a["from-block"] !== undefined ? Number(a["from-block"]) : undefined,
  });
  const text = JSON.stringify(report, null, 2);
  if (a.out) fs.writeFileSync(a.out, text);
  console.log(text);
  process.exit(report.complete ? 0 : 2);
}

module.exports = { recount, holdersAt, checkBallots, loadFromHub, loadFromFile, deployBlock };
if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });

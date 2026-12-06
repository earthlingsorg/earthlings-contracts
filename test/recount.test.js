// Independent recount of the founding vote (tools/recount). Runs against the real V3 contract on the
// Hardhat network; ballots are Snapshot-style EIP-712 envelopes. The ballot box deliberately holds
// violations - the recount must reject each one by itself.
//
// Negative control: RECOUNT_NEGATIVE_CONTROL=1 counts holders "now" (latest block) instead of at the
// snapshot block - the first test must fail.
const assert = require("node:assert/strict");
const { ethers, network } = require("hardhat");
const { recount, loadFromHub } = require("../tools/recount/recount");
const { outcome } = require("../tools/recount/rules20");

const NEGATIVE_CONTROL = process.env.RECOUNT_NEGATIVE_CONTROL === "1";
const DOMAIN = { name: "snapshot", version: "0.1.4" };
const TYPES = {
  Vote: [
    { name: "from", type: "address" }, { name: "space", type: "string" }, { name: "timestamp", type: "uint64" },
    { name: "proposal", type: "bytes32" }, { name: "choice", type: "uint32" }, { name: "reason", type: "string" },
    { name: "app", type: "string" }, { name: "metadata", type: "string" },
  ],
};
const SPACE = "earthlings-dao.eth";
const PROPOSAL = ethers.id("founding-vote-rehearsal");
const START = 1_800_000_000, END = START + 7 * 86400;

async function envelope(wallet, { choice, timestamp = START + 100, proposal = PROPOSAL, space = SPACE }) {
  const message = { from: wallet.address, space, timestamp, proposal, choice, reason: "", app: "earthlings", metadata: "{}" };
  const sig = await wallet.signTypedData(DOMAIN, TYPES, message);
  return { address: wallet.address, sig, data: { domain: DOMAIN, types: { EIP712Domain: [], ...TYPES }, message } };
}

describe("recount (document 20)", function () {
  this.timeout(300000);
  let contract, admin, minter, funder, holders, snapshot, newcomer;

  before(async function () {
    [admin, minter, funder] = await ethers.getSigners();
    const F = await ethers.getContractFactory("EarthlingPassportV3");
    contract = await F.deploy(admin.address, minter.address, 1000);
    holders = Array.from({ length: 150 }, () => ethers.Wallet.createRandom().connect(ethers.provider));
    for (let i = 0; i < holders.length; i++) {
      await contract.connect(minter).mintPassport(holders[i].address, `ELP-${i}`, "Earthling", `h-${i}`);
    }
    snapshot = await ethers.provider.getBlockNumber();
    // After the snapshot: holder 0 exits (still votes - held it at the snapshot), a newcomer joins (does not).
    await (await funder.sendTransaction({ to: holders[0].address, value: ethers.parseEther("1") })).wait();
    await (await contract.connect(holders[0]).burnByHolder(await contract.tokenOfOwner(holders[0].address))).wait();
    newcomer = ethers.Wallet.createRandom();
    await contract.connect(minter).mintPassport(newcomer.address, "ELP-new", "Earthling", "h-new");
  });

  async function box() {
    const ballots = [];
    const put = async (w, opts, extra = {}) => ballots.push({ voter: w.address, choice: opts.choice, ...extra, envelope: await envelope(w, opts) });
    for (let i = 0; i < 70; i++) await put(holders[i], { choice: 1 });             // 70 for (holder 0 exited after the snapshot)
    for (let i = 70; i < 104; i++) await put(holders[i], { choice: 2 });           // 34 against -> 67.3%
    // violations
    await put(holders[104], { choice: 1, timestamp: START + 50 });                // replaced by a later ballot of the same address
    await put(holders[104], { choice: 2, timestamp: START + 60 });                //   ...this one counts (against)
    ballots.push({ voter: holders[105].address, choice: 1, envelope: await envelope(holders[106], { choice: 1 }) }); // signed by someone else
    await put(holders[107], { choice: 1, proposal: ethers.id("other") });         // other proposal
    await put(holders[108], { choice: 1, timestamp: END + 1 });                   // after the end
    await put(newcomer, { choice: 2 });                                           // not a holder at the snapshot (votes against: a recount at "now" would differ)
    await put(holders[109], { choice: 3 });                                       // no such choice (no "abstain")
    await put(holders[110], { choice: 1 }, { choice: 2 });                        // hub reports another choice than signed
    await put(holders[111], { choice: 1, space: "other.eth" });                   // other space
    ballots.push({ voter: holders[112].address, choice: 1, envelope: null, fetchError: "HTTP 504" }); // envelope not fetched
    return ballots;
  }

  it("counts at the snapshot block and rejects every violation by itself", async function () {
    const source = { proposal: { id: PROPOSAL, start: START, end: END, snapshot, network: network.config.chainId, space: SPACE }, ballots: await box() };
    if (NEGATIVE_CONTROL) source.proposal.snapshot = await ethers.provider.getBlockNumber();
    const r = await recount({ provider: ethers.provider, contract: await contract.getAddress(), source });
    assert.equal(r.holders_at_snapshot, 150);
    assert.deepEqual(r.holder_check_mismatches, []);
    assert.equal(r.outcome.votes_for, 70, "holder 0 exited after the snapshot and still votes");
    assert.equal(r.outcome.votes_against, 35);
    assert.equal(r.outcome.result, "adopted");
    assert.deepEqual(r.ballots_rejected, {
      replaced_by_later_ballot_of_same_address: 1, signature_not_by_voter: 1, other_proposal: 1,
      outside_voting_period: 1, not_a_holder_at_snapshot: 1, no_such_choice: 1, choice_differs_from_hub: 1, other_space: 1,
    });
    assert.equal(r.ballots_unverified.length, 1);
    assert.equal(r.complete, false, "an unfetched envelope makes the recount incomplete, not silently smaller");
    assert.equal(r.scanned_from_block > 0, true, "deployment block found by itself");
  });

  it("a recount done later gives the same result", async function () {
    const source = { proposal: { id: PROPOSAL, start: START, end: END, snapshot, space: SPACE }, ballots: await box() };
    const a = await recount({ provider: ethers.provider, contract: await contract.getAddress(), source });
    for (let i = 0; i < 5; i++) await network.provider.send("evm_mine");
    await (await funder.sendTransaction({ to: holders[1].address, value: ethers.parseEther("1") })).wait();
    await (await contract.connect(holders[1]).burnByHolder(await contract.tokenOfOwner(holders[1].address))).wait();
    const b = await recount({ provider: ethers.provider, contract: await contract.getAddress(), source });
    assert.deepEqual(b.outcome, a.outcome);
  });

  it("wrong chain - refuses instead of counting", async function () {
    const source = { proposal: { id: PROPOSAL, start: START, end: END, snapshot, network: 1 }, ballots: [] };
    await assert.rejects(recount({ provider: ethers.provider, contract: await contract.getAddress(), source }), /chain/);
  });

  it("Snapshot hub source: pages by time without duplicates, fetches envelopes, keeps failures visible", async function () {
    const votes = [];
    for (let i = 0; i < 5; i++) votes.push({ voter: holders[i].address, choice: 1, created: START + 10 + (i < 3 ? 0 : 1), ipfs: "Qm" + i, env: await envelope(holders[i], { choice: 1 }) });
    let pages = 0;
    const fetchImpl = async (url, opts) => {
      if (url === "hub") {
        const { query, variables } = JSON.parse(opts.body);
        if (query.includes("proposal(")) {
          return { ok: true, json: async () => ({ data: { proposal: { id: PROPOSAL, start: START, end: END, snapshot: String(snapshot), choices: ["For", "Against"], type: "single-choice", network: "31337", space: { id: SPACE } } } }) };
        }
        pages++;
        const page = votes.filter((v) => v.created >= variables.since).slice(variables.skip, variables.skip + 2).map(({ env, ...v }) => v);
        return { ok: true, json: async () => ({ data: { votes: page } }) };
      }
      const v = votes.find((x) => url === "ipfs/" + x.ipfs);
      if (v.ipfs === "Qm3") return { ok: false, status: 504 };
      return { ok: true, json: async () => v.env };
    };
    const src = await loadFromHub({ hub: "hub", ipfs: "ipfs/", proposalId: PROPOSAL, fetchImpl });
    assert.equal(src.ballots.length, 5, "every vote once");
    assert.ok(pages >= 3, "paged");
    assert.equal(src.proposal.snapshot, snapshot);
    const r = await recount({ provider: ethers.provider, contract: await contract.getAddress(), source: src });
    assert.equal(r.ballots_counted, 4);
    assert.equal(r.ballots_unverified.length, 1);
    assert.equal(r.complete, false);
  });

  it("rules of document 20, sections 6 and 7", function () {
    const o = (a) => outcome(a).result;
    assert.equal(o({ votesFor: 70, votesAgainst: 35, base: 159 }), "adopted");         // exactly 2/3
    assert.equal(o({ votesFor: 69, votesAgainst: 36, base: 159 }), "not_adopted");     // 65.7%
    assert.equal(o({ votesFor: 99, votesAgainst: 0, base: 100 }), "postponed");        // 99 < 100
    assert.equal(o({ votesFor: 100, votesAgainst: 0, base: 334 }), "postponed");       // 29.94% < 30%
    assert.equal(o({ votesFor: 100, votesAgainst: 0, base: 333 }), "adopted");         // 30.03%
    assert.equal(o({ votesFor: 100, votesAgainst: 0, base: 400, postponementsUsed: 2 }), "adopted");     // 25% >= 20%
    assert.equal(o({ votesFor: 100, votesAgainst: 0, base: 501, postponementsUsed: 2 }), "not_adopted"); // 19.96%
    assert.equal(o({ votesFor: 90, votesAgainst: 0, base: 100, postponementsUsed: 2 }), "not_adopted");  // 100 is not lifted
    assert.equal(o({ votesFor: 0, votesAgainst: 0, base: 0 }), "postponed");
    assert.throws(() => outcome({ votesFor: 1.5, votesAgainst: 0, base: 10 }));
  });
});

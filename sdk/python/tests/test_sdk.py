"""End-to-end tests of the Python SDK against the real server. Every signature made here
(sign-in, provider attestations, x402 Permit2 payments) is verified by the TypeScript server,
which proves the two implementations agree byte for byte."""
from __future__ import annotations

import time
import uuid

import httpx
import pytest

from attesta import AsyncClient, AttestaError, Client, Wallet, canonical, models


def make_provider(base: str, price: str = "2.00"):
    owner, agent = Wallet.create(), Wallet.create()
    node = f"py-{uuid.uuid4().hex[:8]}"
    gpu = f"GPU-{node}"
    pc = Client(base)
    pc.sign_in(owner, role="provider")
    reg = pc.providers.register(payout_wallet=owner.address, agent_key=agent.address, trust_class="bonded_attested", region="us-east", nodes=[{"node_id": node, "sku": "H100", "gpus": 1, "gpu_uuids": [gpu], "price_net_usdg_per_gpu_hour": price, "measurement": "sha256:py"}])
    agreement = httpx.post(base + "/dev/wallet/send-bond", json={"ref": reg["bond_transactions"][0]["ref"]}).json()["agreement_id"]
    pc.providers.confirm_bond(agreement)
    report = {"node_id": node, "platform": "gpu", "gpu_uuids": [gpu], "measurement": "sha256:py", "nonce": "node", "issued_at": int(time.time())}
    out = pc.providers.attest_node(report, agent.sign_attesta("attestation_v1", report))
    assert out["verified"] and out["listed"], out  # server verified a Python-made signature
    pc.providers.heartbeat([{"node_id": node, "available": True}])
    return pc, agent, node, gpu


def test_canonical_matches_server_rules():
    assert canonical({"b": 1, "a": [True, None, "x"], "c": {"z": 1, "y": "é"}}) == '{"a":[true,null,"x"],"b":1,"c":{"y":"é","z":1}}'


def test_catalog_and_typed_models(server):
    make_provider(server)
    c = Client(server)
    skus = c.skus.list()
    assert [s.id for s in skus] == ["H100", "H200"] and isinstance(skus[0], models.SkuInfo)
    assert skus[0].available == 1 and skus[1].available == 0
    cfg = c.config.get()
    assert cfg["chain_id"] == 4663 and cfg["panel"] == {"size": 3, "threshold": 2}
    offers = c.offers.search(sku="H100")
    assert offers and isinstance(offers[0], models.Offer)
    q = c.quotes.create(sku="H100", gpus=1, trust_class="bonded_attested", hours=6)
    assert isinstance(q, models.Quote) and q.line_items.attestaFeeBps == 300


def test_full_rental_flow(server):
    pc, agent, node, gpu = make_provider(server, price="1.50")
    buyer = Wallet.create()
    c = Client(server)
    c.sign_in(buyer)
    offer = next(o for o in c.offers.search(sku="H100") if o.provider_id and o.price_net_usdg_per_gpu_hour == "1.5")
    q = c.quotes.create(sku="H100", gpus=1, trust_class="bonded_attested", hours=6)
    assert q.offer_id == offer.id
    pv = c.spend.preview(action="launch", quote_id=q.quote_id)
    assert pv.allowed, pv.denials
    job = c.jobs.launch(preview_id=pv.preview_id, quote_id=q.quote_id, image="pytorch/pytorch:latest", ports=[8888])
    assert job.state == "bond_ready" and len(job.next_actions) == 2
    for a in job.next_actions:  # stand-in for the buyer's wallet sending the Bull transactions
        sent = httpx.post(server + "/dev/wallet/send-stream", json={"steps": a.steps}).json()
        job = c.jobs.funded(job.id, a.stream_key, sent["stream_id"], sent["tx_hashes"])
    assert job.state == "provisioning"
    # provider agent attests the job with the job nonce
    hb = pc.providers.heartbeat([{"node_id": node, "available": True}])
    asg = next(x for x in hb["assignments"] if x["job_id"] == job.id)
    report = {"node_id": node, "platform": "gpu", "gpu_uuids": [gpu], "measurement": "sha256:py", "nonce": asg["attestation_nonce"], "issued_at": int(time.time())}
    assert pc.providers.attest_job(job.id, report, agent.sign_attesta("attestation_v1", report)).state == "streaming"
    # early close: streams pause, the buyer cancels them, the job settles with a public receipt
    cpv = c.spend.preview(action="close", job_id=job.id)
    job = c.jobs.close(job.id, cpv.preview_id)
    assert job.state == "closing"
    for a in [x for x in job.next_actions if x.kind == "cancel"]:
        httpx.post(server + "/dev/wallet/cancel-stream", json={"stream_id": a.stream_id, "from": buyer.address})
    for _ in range(40):  # the worker settles on its next pass (every 5 s)
        job = c.jobs.get(job.id)
        if job.state in ("settled", "refunded"):
            break
        time.sleep(0.5)
    # closed within a second of starting: nothing or almost nothing vested, so either outcome is right
    assert job.state in ("settled", "refunded")
    receipt = c.receipts.get(job.id)
    assert len(receipt["receipt_hash"]) == 64 and receipt["panel"]["threshold"] == 2


def test_errors_are_typed(server):
    make_provider(server)
    c = Client(server)
    c.sign_in(Wallet.create())
    q = c.quotes.create(sku="H100", gpus=1, trust_class="bonded_attested", hours=6)
    with pytest.raises(AttestaError) as e:
        c.jobs.launch(preview_id="", quote_id=q.quote_id)
    assert e.value.status == 400 and e.value.code == "preview_required"
    with pytest.raises(AttestaError) as e:
        c.quotes.create(sku="H100", gpus=1, trust_class="bonded_attested", cap_usdg="lots")
    assert e.value.code == "bad_amount"
    with pytest.raises(AttestaError) as e:
        Client(server).jobs.list()
    assert e.value.status == 401


def test_policy_tighten_and_loosen_with_reauth(server):
    w = Wallet.create()
    c = Client(server)
    c.sign_in(w)
    assert c.policy.set(hourlyCapUsdg="40").hourlyCapUsdg == "40"
    with pytest.raises(AttestaError) as e:
        c.policy.set(hourlyCapUsdg="400")
    assert e.value.code == "reauth_required"
    ch = c.auth.policy_challenge(w.address, hourlyCapUsdg="400")
    assert c.policy.set(hourlyCapUsdg="400", reauth={"nonce": ch["nonce"], "signature": w.sign_text(ch["message"])}).hourlyCapUsdg == "400"


def test_x402_paid_quote_and_hold(server):
    make_provider(server)
    w = Wallet.create()
    httpx.post(server + "/dev/x402/fund", json={"address": w.address, "amount_usdg": "1"})
    c = Client(server)
    res = c.x402.quote(w, sku="H100", gpus=1, trust_class="bonded_attested", hours=6)
    assert res.payment and res.payment.success and res.payment.network == "eip155:4663"
    assert res.data.paid_by and res.data.paid_by.lower() == w.address.lower()
    hold = c.x402.hold(w, res.data.quote_id, max_usdg="0.1")
    assert hold.data.held_for == w.address.lower() and hold.payment.success
    with pytest.raises(AttestaError) as e:
        c.x402.quote(w, sku="H100", gpus=1, trust_class="bonded_attested", hours=6, max_usdg="0.0001")
    assert e.value.code == "price_too_high"  # refused client-side: nothing was signed or paid
    disc = c.x402.discovery()
    assert disc["x402Version"] == 2 and len(disc["items"]) == 2


def test_x402_unfunded_wallet_is_refused(server):
    make_provider(server)
    w = Wallet.create()
    with pytest.raises(AttestaError) as e:
        Client(server).x402.quote(w, sku="H100", gpus=1, trust_class="bonded_attested", hours=6)
    assert e.value.status in (402, 412)


async def test_async_client(server):
    make_provider(server)
    w = Wallet.create()
    httpx.post(server + "/dev/x402/fund", json={"address": w.address, "amount_usdg": "1"})
    async with AsyncClient(server) as ac:
        await ac.sign_in(w)
        skus = await ac.skus.list()
        assert len(skus) == 2
        q = await ac.quotes.create(sku="H100", gpus=1, trust_class="bonded_attested", hours=6)
        pv = await ac.spend.preview(action="launch", quote_id=q.quote_id)
        assert pv.allowed
        paid = await ac.x402.quote(w, sku="H100", gpus=1, trust_class="bonded_attested", hours=6)
        assert paid.payment.success


def test_credits_are_private_to_the_wallet(server):
    w = Wallet.create()
    c = Client(server)
    c.sign_in(w)
    assert c.credits.list().wallet == w.address.lower()
    assert c.credits.list(w.address).wallet == w.address.lower()
    with pytest.raises(AttestaError) as e:
        c.credits.list("0x" + "77" * 20)
    assert e.value.code == "not_your_wallet"

# Threat model

**Status: skeleton.** Required to be complete before mainnet (`BUILD_BRIEF.md` §5.21, §10.3). Each threat needs: assets at risk, attack path, detection, mitigation, residual risk, and an owner. Mitigations listed here come from the brief; fill in the rest as components land.

## Trust assumptions (state these publicly)

- Bull contracts hold all funds. They are **unaudited beta**; jobs are capped at $1,000 USDG until an audit is published.
- The executor wallet faithfully relays 2-of-3 panel votes to Bull. It is a single onchain arbiter, not native k-of-n.
- Attesta openly holds one of three verifier seats.
- `aggregated` hosts make no confidentiality claim.

## Threats

| # | Threat | Brief mitigations | Detection / runbook |
| --- | --- | --- | --- |
| T1 | Stolen agent session key | Scoped session keys with expiry and caps; preview-before-spend; 10 confirmed mutations/hour; exposure ≤ one interval | TODO |
| T2 | Malicious provider (fake GPU, spoofed meter, early stop) | Attestation vs registered measurement; signed DCGM meters; ECC/health fails non-billable; bond slashing; spot-checks | TODO |
| T3 | Captured executor wallet | Multisig or HSM-backed key; executor can pause/resume but never move stream funds (Bull rule); published votes; separate from treasury | TODO |
| T4 | Rogue or colluding verifier | 2-of-3 threshold; USDG verifier bonds with slashing; rotation; minority votes published | TODO |
| T5 | Robinhood Chain halt or RPC outage | Halt new jobs; status page; indexer is source of truth for funding | TODO |
| T6 | Bull contract bug / stuck funds | Job cap; pinned bytecode + SDK hash; operator cancel + credit path; make-good reserve (open) | TODO |
| T7 | RunPod ToS shutdown or consent withdrawn | Consent gate; multi-source supply; failover; RunPod is inventory, not the product | TODO |
| T8 | Missed pause (stream keeps vesting after failed attest) | 15 s pause SLA; Sev-0 alert; short intervals | TODO |
| T9 | Sanctions / geo screening outage | Fail closed for new funding | TODO |
| T10 | Forged "we paid" callback | Funded only after indexer confirms `to` and amount; signed webhooks | TODO |
| T11 | License contamination (GPL in core) | License CI; runpod-python and permissionless.js instead of GPL tools | TODO |

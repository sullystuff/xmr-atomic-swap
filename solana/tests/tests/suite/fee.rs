//! Amendment 2: the protocol fee is configuration. `set_fee` (admin, ceiling of 5 bps, zero on a
//! fresh deployment), the fee pinned into the swap at `lock` / `take`, the paying party's limit
//! (`FeeAboveMax`), and the exactness of a fee of zero: a claim at 0 bps neither needs nor
//! touches any treasury account. `fee.json` is replayed here.
use crate::common::*;
use solana_instruction::Instruction;
use solana_keypair::Keypair;
use solana_pubkey::Pubkey;
use solana_signer::Signer;

const AMOUNT: u64 = 1_500_000_000;
const D: u64 = 15_000_000;
const ASSETS: [u8; 2] = [ASSET_SOL, ASSET_USDC];
const DIRECTIONS: [u8; 2] = [DIR_A, DIR_B];

fn fee_of(amount: u64, bps: u16) -> u64 {
    (amount as u128 * bps as u128 / 10_000) as u64
}

/// `FeeChanged { old, new, at }`.
fn fee_changed(res: &litesvm::types::TransactionMetadata) -> (u16, u16, i64) {
    let evs = logged_events(res, "FeeChanged");
    assert_eq!(evs.len(), 1);
    let e = &evs[0];
    assert_eq!(e.len(), 12);
    (u16::from_le_bytes([e[0], e[1]]), u16::from_le_bytes([e[2], e[3]]), i64::from_le_bytes(e[4..12].try_into().unwrap()))
}

/// The claimer's key and secret: A the operator and the maker's share, B the taker's.
fn claimer(w: &World, m: &MakerFx, fx: &SwapFx) -> (Keypair, [u8; 32]) {
    if fx.direction == DIR_A {
        (m.operator.insecure_clone(), w.maker_secret(m, fx))
    } else {
        (fx.taker.insecure_clone(), fx.s_t)
    }
}

/// Claim by the claimer's wallet; returns what moved.
fn claim(w: &mut World, m: &MakerFx, fx: &SwapFx) -> Moved {
    let (signer, secret) = claimer(w, m, fx);
    let l = w.ledger(m, fx);
    ok(w.call(m, fx, &Call::Claim(secret), &signer));
    l.moved(w, (fx.direction == DIR_B) as u64, (fx.direction == DIR_A) as u64, false)
}

/// What a claim of the standard swap moves when the swap carries `fee_bps`.
fn claim_moves(direction: u8, fee_bps: u16) -> Moved {
    let fee = fee_of(AMOUNT, fee_bps);
    if direction == DIR_A {
        Moved { payout: (AMOUNT - fee) as i128, treasury: fee as i128, ..Moved::default() }
    } else {
        Moved { taker: (AMOUNT - fee + D) as i128, treasury: fee as i128, ..Moved::default() }
    }
}

// ------------------------------------------------------------------ set_fee

#[test]
fn a_fresh_deployment_charges_no_fee() {
    let mut w = World::fresh();
    assert_eq!(w.fee(), 0, "Config.fee_bps at 188 after initialize");
    assert_eq!(w.data(&w.config)[188..256], [0u8; 68], "fee_bps and the 66 reserved bytes");
    assert_eq!(vectors("fee")["initial_fee_bps"], 0);
    assert_eq!(vectors("fee")["max_fee_bps"].as_u64().unwrap() as u16, MAX_FEE_BPS);
    // The caps are the one thing a deployment must set; the fee needs no step.
    ok(w.set_caps(true, [u64::MAX; 2], [u64::MAX; 2]));
    for asset in ASSETS {
        for direction in DIRECTIONS {
            let (m, fx) = w.swap_at(asset, direction, &Terms::default(), Stage::Ready);
            assert_eq!(w.swap(&fx.pda).unwrap().fee_bps, 0);
            assert_eq!(claim(&mut w, &m, &fx), claim_moves(direction, 0), "asset {asset} direction {direction}");
        }
    }
    assert_eq!((w.tokens(&w.treasury_vault), w.lamports(&w.treasury)), (0, w.rent(16)), "the treasury holds its rent and nothing else");
}

#[test]
fn set_fee_is_the_admins_alone_and_stops_at_the_ceiling() {
    let mut w = World::fresh();
    let m = w.register_maker();
    let admin = w.admin.insecure_clone();
    // Every value up to the ceiling, raising and lowering, and the same value again.
    let mut current = 0u16;
    for new in [1u16, 5, 4, 4, 0, 3, 5, 2, 0, 0, 5] {
        w.warp(7);
        let res = ok(w.set_fee(new));
        assert_eq!(fee_changed(&res), (current, new, w.now()));
        assert_eq!(w.fee(), new);
        current = new;
    }
    // Above the ceiling: refused, whatever the fee in force.
    for start in [5u16, 0, 3] {
        ok(w.set_fee(start));
        for new in [MAX_FEE_BPS + 1, 7, 10, 500, 10_000, u16::MAX] {
            let res = w.set_fee(new);
            assert!(is_err(&res, "FeeTooHigh"), "{new}: {}", err_string(&res));
            assert_eq!(w.fee(), start);
        }
    }
    // Nobody else: the treasury authority, a maker's operator and owner, a stranger. The caller
    // is checked before the value.
    let others = [w.treasury_authority.insecure_clone(), m.operator.insecure_clone(), m.owner.insecure_clone(), w.stranger.insecure_clone()];
    for who in &others {
        for new in [0u16, 1, 5, 6, u16::MAX] {
            let ix = w.set_fee_ix(&who.pubkey(), new);
            assert_err(w.send(&[ix], &[who]), "Unauthorized");
        }
        // Nor without the admin's signature.
        let mut ix = w.set_fee_ix(&admin.pubkey(), 1);
        ix.accounts[0].is_signer = false;
        assert!(w.send(&[ix], &[who]).is_err());
    }
    assert_eq!(w.fee(), 3);
    // The right is the admin key's: it moves with `transfer_admin`.
    let next = w.fund(SOL);
    let ix = w.admin_ix(&admin.pubkey(), Enc::ix("transfer_admin").key(&next.pubkey()).0);
    ok(w.send(&[ix], &[&admin]));
    assert_err(w.set_fee(1), "Unauthorized");
    let ix = w.set_fee_ix(&next.pubkey(), 1);
    ok(w.send(&[ix], &[&next]));
    assert_eq!(w.fee(), 1);
    // A frozen configuration keeps its fee for good.
    let ix = w.admin_ix(&next.pubkey(), Enc::ix("freeze_config").0);
    ok(w.send(&[ix], &[&next]));
    for new in [0u16, 1, 5, 6] {
        let ix = w.set_fee_ix(&next.pubkey(), new);
        assert_err(w.send(&[ix], &[&next]), "ConfigFrozen");
    }
    assert_eq!(w.fee(), 1);
}

#[test]
fn fee_json_set_fee() {
    let v = vectors("fee");
    let cases: Vec<_> = v["cases"].as_array().unwrap().iter().filter(|c| c["input"]["op"] == "set_fee").collect();
    assert_eq!(cases.len(), 11);
    for case in cases {
        let (i, name) = (&case["input"], case["name"].as_str().unwrap());
        let mut w = World::fresh();
        let m = w.register_maker();
        let start = i["fee_bps"].as_u64().unwrap() as u16;
        if start != 0 {
            ok(w.set_fee(start));
        }
        let signer = match i["caller"].as_str().unwrap() {
            "admin" => w.admin.insecure_clone(),
            "treasury_authority" => w.treasury_authority.insecure_clone(),
            "operator" => m.operator.insecure_clone(),
            "anyone" => w.stranger.insecure_clone(),
            other => panic!("caller {other}"),
        };
        let new = i["new_fee_bps"].as_u64().unwrap() as u16;
        let ix = w.set_fee_ix(&signer.pubkey(), new);
        let res = w.send(&[ix], &[&signer]);
        if case["valid"].as_bool().unwrap() {
            let out = &case["output"];
            let (old, emitted, at) = fee_changed(&ok(res));
            assert_eq!((old as u64, emitted as u64, at), (out["event"]["old"].as_u64().unwrap(), out["event"]["new"].as_u64().unwrap(), w.now()), "{name}");
            assert_eq!(w.fee() as u64, out["fee_bps"].as_u64().unwrap(), "{name}");
        } else {
            let want = case["error"].as_str().unwrap();
            assert!(is_err(&res, want), "{name}: {}", err_string(&res));
            assert_eq!(w.fee(), start, "{name}");
        }
    }
}

// ------------------------------------------------------------------ the fee of a claim

#[test]
fn fee_json_fee_of_a_claim() {
    let v = vectors("fee");
    let mut replayed = 0;
    for case in v["cases"].as_array().unwrap().iter().filter(|c| c["input"]["op"] == "fee") {
        let on_solana = case["chains"].as_array().unwrap().iter().any(|c| c == "solana");
        if !on_solana {
            // Amounts above u64 exist on Ethereum only.
            assert!(crate::fees::u128_of(&case["input"]["amount"]) > u64::MAX as u128);
            continue;
        }
        let (i, out, name) = (&case["input"], &case["output"], case["name"].as_str().unwrap());
        let (amount, fee_bps) = (num(&i["amount"]), i["fee_bps"].as_u64().unwrap() as u16);
        let (fee, to_claimer) = (num(&out["fee"]), num(&out["to_claimer"]));
        assert_eq!(out["treasury_payout"].as_bool().unwrap(), fee > 0, "{name}");
        // The largest amounts exist only as tokens; and in direction B `amount + deposit` must
        // fit the amount type, so u64::MAX is a direction-A amount.
        let assets: &[u8] = if amount > 1_000_000 * SOL { &[ASSET_USDC] } else { &ASSETS };
        for &asset in assets {
            let (treasury, maker, _) = crate::fees::claim_at(asset, DIR_A, amount, fee_bps);
            assert_eq!((treasury, maker), (fee as i128, to_claimer as i128), "{name} A asset {asset}");
            if amount < u64::MAX {
                let (treasury, taker, deposit) = crate::fees::claim_at(asset, DIR_B, amount, fee_bps);
                assert_eq!((treasury, taker), (fee as i128, to_claimer as i128 + deposit as i128), "{name} B asset {asset}");
            }
            replayed += 1;
        }
    }
    assert_eq!(replayed, 7 * 2 + 2, "nine Solana cases: seven on both assets, the two u64::MAX ones as tokens");
}

#[test]
fn the_treasury_receives_exactly_the_fee_the_swap_opened_with() {
    // Every fee the configuration can hold, both assets, both directions, with the fee in force
    // then set to every other value before the claim.
    for asset in ASSETS {
        for direction in DIRECTIONS {
            for opened_at in 0..=MAX_FEE_BPS {
                let mut w = World::new();
                ok(w.set_fee(opened_at));
                let (m, fx) = w.swap_at(asset, direction, &Terms::default(), Stage::Ready);
                assert_eq!(w.swap(&fx.pda).unwrap().fee_bps, opened_at);
                let later = (opened_at + 3) % (MAX_FEE_BPS + 1);
                ok(w.set_fee(later));
                let (signer, secret) = claimer(&w, &m, &fx);
                let l = w.ledger(&m, &fx);
                let res = ok(w.call(&m, &fx, &Call::Claim(secret), &signer));
                let moved = l.moved(&w, (direction == DIR_B) as u64, (direction == DIR_A) as u64, false);
                let label = format!("asset {asset} direction {direction} opened at {opened_at}, claimed under {later}");
                assert_eq!(moved, claim_moves(direction, opened_at), "{label}");
                assert_eq!(moved.treasury, (AMOUNT as i128 * opened_at as i128) / 10_000, "{label}");
                let ev = &logged_events(&res, "Claimed")[0];
                assert_eq!(u64::from_le_bytes(ev[113..121].try_into().unwrap()), fee_of(AMOUNT, opened_at), "{label}: the event's fee");
                let s = w.swap(&fx.pda).unwrap();
                assert_eq!((s.state, s.fee_bps, s.owed_treasury), (DONE, opened_at, 0), "{label}");
            }
        }
    }
}

#[test]
fn an_open_swap_settles_at_its_pinned_fee_after_the_fee_is_raised_and_after_it_is_lowered() {
    for asset in ASSETS {
        for direction in DIRECTIONS {
            for (opened_at, changes) in [(0u16, [5u16, 1, 5]), (5, [0, 3, 0]), (2, [4, 0, 5]), (3, [1, 5, 0])] {
                let label = format!("asset {asset} direction {direction} opened at {opened_at}");
                let mut w = World::new();
                ok(w.set_fee(opened_at));
                // The swap, and a neighbour opened after the first change: each keeps its own.
                let (m, mut fx) = w.swap_at(asset, direction, &Terms::default(), Stage::Active);
                let pinned = |w: &World, fx: &SwapFx| w.swap(&fx.pda).unwrap().fee_bps;
                assert_eq!(pinned(&w, &fx), opened_at);
                ok(w.set_fee(changes[0]));
                w.warp(90);
                ok(w.notice(&m, &mut fx));
                let (m2, neighbour) = w.swap_at(asset, direction, &Terms::default(), Stage::Ready);
                assert_eq!((pinned(&w, &fx), pinned(&w, &neighbour)), (opened_at, changes[0]), "{label}");
                ok(w.set_fee(changes[1]));
                ok(w.ready(&m, &fx));
                assert_eq!(pinned(&w, &fx), opened_at, "{label}");
                ok(w.set_fee(changes[2]));
                assert_eq!(claim(&mut w, &m, &fx), claim_moves(direction, opened_at), "{label}");
                assert_eq!(claim(&mut w, &m2, &neighbour), claim_moves(direction, changes[0]), "{label}: the neighbour");
                assert_eq!((pinned(&w, &fx), pinned(&w, &neighbour), w.fee()), (opened_at, changes[0], changes[2]), "{label}");
            }
        }
    }
}

// ------------------------------------------------------------------ the paying party's limit

/// The maker's live offer for `(asset, direction)` accepting fees up to `max_fee_bps`.
fn offer_accepting(w: &mut World, m: &mut MakerFx, asset: u8, direction: u8, max_fee_bps: u16, mode: u8) -> (Pubkey, Terms) {
    let terms = Terms { max_fee_bps, mode, ..Terms::default() };
    let offer = w.offer_pda(&m.pda, asset, direction);
    // The first time: the offer and its key pool. Again: the terms only (`set_offer` keeps the
    // pool, and a filled, unused slot cannot be refilled).
    if w.exists(&offer) {
        ok(w.set_offer(m, asset, direction, &terms));
        ok(w.refresh(m, &[(asset, direction, true, [PRICE, 0, 0], 1_000_000 * XMR)]));
    } else {
        w.live_offer(m, asset, direction, &terms, PRICE);
    }
    assert_eq!(w.offer(&offer).max_fee_bps, max_fee_bps);
    assert_eq!(w.offer(&offer).terms_hash, terms.hash(asset, direction), "the limit is the fee field of the terms hash");
    (offer, terms)
}

#[test]
fn fee_json_the_binding_in_both_directions() {
    let v = vectors("fee");
    let cases: Vec<_> = v["cases"].as_array().unwrap().iter().filter(|c| c["input"]["op"] == "accept").collect();
    assert_eq!(cases.len(), 7);
    for case in cases {
        let (i, name) = (&case["input"], case["name"].as_str().unwrap());
        let (fee, max) = (i["fee_bps"].as_u64().unwrap() as u16, i["max_fee_bps"].as_u64().unwrap() as u16);
        for asset in ASSETS {
            let mut w = World::new();
            ok(w.set_fee(fee));
            let mut m = w.register_maker();
            // A: the limit is the maker's, in its offer and in its quote. B: the taker's, in
            // `take`; there the offer's own limit is zero, and must not matter.
            let (offer_a, _) = offer_accepting(&mut w, &mut m, asset, DIR_A, max, 0);
            let (offer_b, _) = offer_accepting(&mut w, &mut m, asset, DIR_B, 0, 0);
            let taker = w.fund(1_000 * SOL);
            if asset == ASSET_USDC {
                w.mint_to(&taker.pubkey(), 1_000_000_000_000);
            }
            let (_, share, pok) = m.new_share();
            let quote_terms = Terms { max_fee_bps: max, ..Terms::default() };
            let (ix, quote) = w.post_quote_ix(&m, 7, &taker.pubkey(), asset, DIR_A, XMR, AMOUNT, &quote_terms, &share, &pok, w.now() + 60);
            let op = m.operator.insecure_clone();
            ok(w.send(&[ix], &[&op]));
            assert_eq!(u16::from_le_bytes(w.data(&quote)[166..168].try_into().unwrap()), max, "Quote.max_fee_bps at 166");

            let (fx_a, raw_a) = w.prepare_open(&m, asset, DIR_A, XMR, Source::Offer(offer_a));
            let (fx_q, raw_q) = w.prepare_open_for(&m, taker, asset, DIR_A, XMR, Source::Quote(quote, op.pubkey()), rand16());
            let (fx_b, mut raw_b) = w.prepare_open(&m, asset, DIR_B, XMR, Source::Offer(offer_b));
            raw_b.max_fee_bps = max;
            for (what, fx, raw) in [("lock, offer", &fx_a, &raw_a), ("lock, quote", &fx_q, &raw_q), ("take", &fx_b, &raw_b)] {
                let before = w.open_value(asset);
                let res = w.send_open(fx, raw);
                if case["valid"].as_bool().unwrap() {
                    ok(res);
                    let s = w.swap(&fx.pda).unwrap();
                    assert_eq!(s.fee_bps as u64, case["output"]["swap_fee_bps"].as_u64().unwrap(), "{name} {what} asset {asset}");
                    assert_eq!(s.fee_bps, fee);
                } else {
                    let want = case["error"].as_str().unwrap();
                    assert!(is_err(&res, want), "{name} {what} asset {asset}: {}", err_string(&res));
                    assert!(w.swap(&fx.pda).is_none());
                    assert_eq!(w.open_value(asset), before, "a refused open adds nothing");
                }
            }
            if !case["valid"].as_bool().unwrap() {
                assert!(w.exists(&quote), "{name}: a refused lock does not consume the quote");
            }
        }
    }
}

#[test]
fn a_fee_raised_between_reading_the_offer_and_the_open_is_refused_not_imposed() {
    for asset in ASSETS {
        let mut w = World::new();
        ok(w.set_fee(2));
        let mut m = w.register_maker();

        // ---- direction A: the maker pays; its offer accepts up to 2.
        let (offer, terms) = offer_accepting(&mut w, &mut m, asset, DIR_A, 2, 0);
        // The taker reads the offer and signs a lock. The admin raises the fee before it lands.
        let (fx, raw) = w.prepare_open(&m, asset, DIR_A, XMR, Source::Offer(offer));
        assert_eq!(raw.terms_hash, terms.hash(asset, DIR_A));
        ok(w.set_fee(3));
        assert_err(w.send_open(&fx, &raw), "FeeAboveMax");
        assert!(w.swap(&fx.pda).is_none());
        // The maker cannot be made to pay more by anything the taker passes: `lock` has no fee
        // argument, and an advance approval does not bind the fee either.
        let mut approved = raw.clone();
        approved.approval_ix = Some(0);
        approved.sysvar = Some(IX_SYSVAR);
        let ed = w.approval_ix(&m, &fx.taker.pubkey(), asset, DIR_A, XMR);
        let ix = w.open_ix(&approved);
        assert_err(w.send(&[ed, ix], &[&fx.taker]), "FeeAboveMax");
        // The maker raises its own limit: that is a new offer, with a new terms hash, and the
        // lock the taker signed for the old terms is refused for that reason.
        let (_, wider) = offer_accepting(&mut w, &mut m, asset, DIR_A, 3, 0);
        assert_ne!(wider.hash(asset, DIR_A), terms.hash(asset, DIR_A));
        assert_err(w.send_open(&fx, &raw), "TermsChanged");
        let (fx2, raw2) = w.prepare_open(&m, asset, DIR_A, XMR, Source::Offer(offer));
        ok(w.send_open(&fx2, &raw2));
        assert_eq!(w.swap(&fx2.pda).unwrap().fee_bps, 3);
        // Lowered instead: an open the payer is happy with goes through, at the lower fee.
        ok(w.set_fee(1));
        let (fx3, raw3) = w.prepare_open(&m, asset, DIR_A, XMR, Source::Offer(offer));
        ok(w.send_open(&fx3, &raw3));
        assert_eq!(w.swap(&fx3.pda).unwrap().fee_bps, 1);

        // A taker-bound quote carries the maker's limit the same way.
        ok(w.set_fee(2));
        let taker = w.fund(1_000 * SOL);
        if asset == ASSET_USDC {
            w.mint_to(&taker.pubkey(), 1_000_000_000_000);
        }
        let (_, share, pok) = m.new_share();
        let (ix, quote) = w.post_quote_ix(&m, 9, &taker.pubkey(), asset, DIR_A, XMR, AMOUNT, &Terms { max_fee_bps: 2, ..Terms::default() }, &share, &pok, w.now() + 60);
        let op = m.operator.insecure_clone();
        ok(w.send(&[ix], &[&op]));
        let (fxq, rawq) = w.prepare_open_for(&m, taker, asset, DIR_A, XMR, Source::Quote(quote, op.pubkey()), rand16());
        ok(w.set_fee(5));
        assert_err(w.send_open(&fxq, &rawq), "FeeAboveMax");
        assert!(w.exists(&quote));
        ok(w.set_fee(2));
        ok(w.send_open(&fxq, &rawq));
        assert_eq!(w.swap(&fxq.pda).unwrap().fee_bps, 2);

        // ---- direction B: the taker pays; its `take` states what it saw (0 here).
        ok(w.set_fee(0));
        let (offer_b, _) = offer_accepting(&mut w, &mut m, asset, DIR_B, 5, 0);
        let (fx, mut raw) = w.prepare_open(&m, asset, DIR_B, XMR, Source::Offer(offer_b));
        raw.max_fee_bps = w.fee();
        ok(w.set_fee(1));
        assert_err(w.send_open(&fx, &raw), "FeeAboveMax");
        assert!(w.swap(&fx.pda).is_none());
        // The maker's offer accepting 5 does not speak for the taker; nor does an approval.
        let mut m2 = w.register_maker();
        let (offer_adv, _) = offer_accepting(&mut w, &mut m2, asset, DIR_B, 5, 2);
        let (fxa, mut rawa) = w.prepare_open(&m2, asset, DIR_B, XMR, Source::Offer(offer_adv));
        rawa.max_fee_bps = 0;
        rawa.approval_ix = Some(0);
        rawa.sysvar = Some(IX_SYSVAR);
        let ed = w.approval_ix(&m2, &fxa.taker.pubkey(), asset, DIR_B, XMR);
        let ix = w.open_ix(&rawa);
        assert_err(w.send(&[ed.clone(), ix], &[&fxa.taker]), "FeeAboveMax");
        // The same approval admits the take once the taker accepts the fee: approvals are
        // unchanged by a fee change.
        rawa.max_fee_bps = 1;
        let ix = w.open_ix(&rawa);
        ok(w.send(&[ed, ix], &[&fxa.taker]));
        assert_eq!(w.swap(&fxa.pda).unwrap().fee_bps, 1);
        // Back at what the taker signed for, the very same transaction is accepted.
        ok(w.set_fee(0));
        ok(w.send_open(&fx, &raw));
        assert_eq!(w.swap(&fx.pda).unwrap().fee_bps, 0);
        // And the offer's own limit is not read in B: an offer accepting 0, at a fee of 5.
        ok(w.set_fee(5));
        let (offer_zero, _) = offer_accepting(&mut w, &mut m, asset, DIR_B, 0, 0);
        let (fx, raw) = w.prepare_open(&m, asset, DIR_B, XMR, Source::Offer(offer_zero));
        ok(w.send_open(&fx, &raw));
        assert_eq!(w.swap(&fx.pda).unwrap().fee_bps, 5);
    }
}

#[test]
fn the_fee_limit_is_checked_after_the_inputs_and_before_the_caps() {
    let mut w = World::new();
    let mut m = w.register_maker();
    let (offer_a, _) = offer_accepting(&mut w, &mut m, ASSET_SOL, DIR_A, 4, 0);
    let (offer_b, _) = offer_accepting(&mut w, &mut m, ASSET_SOL, DIR_B, 5, 0);
    // The fee (5) is above both limits, and every cap is zero: the fee answers.
    ok(w.set_caps(true, [0; 2], [0; 2]));
    let (fx, raw) = w.prepare_open(&m, ASSET_SOL, DIR_A, XMR, Source::Offer(offer_a));
    assert_err(w.send_open(&fx, &raw), "FeeAboveMax");
    let (fx, mut raw) = w.prepare_open(&m, ASSET_SOL, DIR_B, XMR, Source::Offer(offer_b));
    raw.max_fee_bps = 4;
    assert_err(w.send_open(&fx, &raw), "FeeAboveMax");
    // An invalid payout address answers before the fee.
    raw.payout = PROGRAM_ID;
    assert_err(w.send_open(&fx, &raw), "PayoutInvalid");
    // With the limit met, the caps answer.
    raw.payout = fx.taker.pubkey();
    raw.max_fee_bps = 5;
    assert_err(w.send_open(&fx, &raw), "SwapCapExceeded");
    // A paused maker answers before either.
    for signer in [m.owner.insecure_clone(), m.operator.insecure_clone()] {
        let ix = w.maker_ix(&signer.pubkey(), &m.pda, Enc::ix("set_paused").bool(true).0);
        ok(w.send(&[ix], &[&signer]));
    }
    raw.max_fee_bps = 0;
    assert_err(w.send_open(&fx, &raw), "Paused");
}

// ------------------------------------------------------------------ zero is exact

/// What stands in the treasury's place in a claim.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Broken {
    /// USDC: `treasury_vault` is not passed at all.
    VaultAbsent,
    /// USDC: the right vault, frozen.
    VaultFrozen,
    /// USDC: somebody else's token account.
    VaultWrong,
    /// USDC: an address that is a wallet, not a token account.
    VaultNotAToken,
    /// USDC: an address at which nothing exists.
    VaultNowhere,
    /// The `treasury` slot holds another wallet. (The slot is not optional in the frozen
    /// interface and must be writable, so it cannot be left out; this and the next are the
    /// nearest things to "absent".)
    TreasuryWrong,
    /// The `treasury` slot holds an address at which nothing exists.
    TreasuryNowhere,
    /// SOL: the Treasury account itself cannot receive lamports.
    TreasuryBlocked,
}

/// Apply `b` to a claim instruction (and, for the two that are about state, to the world).
/// Returns the account that was put in the treasury's place, if any.
fn break_treasury(w: &mut World, ix: &mut Instruction, b: Broken) -> Option<Pubkey> {
    match b {
        Broken::VaultAbsent => {
            ix.accounts[S_TREASURY_VAULT] = opt(None, true);
            None
        }
        Broken::VaultFrozen => {
            let tv = w.treasury_vault;
            w.set_frozen(&tv, true);
            None
        }
        Broken::VaultWrong => {
            let other = w.fund(SOL);
            let token = w.mint_to(&other.pubkey(), 77);
            ix.accounts[S_TREASURY_VAULT].pubkey = token;
            Some(token)
        }
        Broken::VaultNotAToken => {
            let other = w.fund(SOL).pubkey();
            ix.accounts[S_TREASURY_VAULT].pubkey = other;
            Some(other)
        }
        Broken::VaultNowhere => {
            let nowhere = Keypair::new().pubkey();
            ix.accounts[S_TREASURY_VAULT].pubkey = nowhere;
            Some(nowhere)
        }
        Broken::TreasuryWrong => {
            let other = w.fund(SOL).pubkey();
            ix.accounts[S_TREASURY].pubkey = other;
            Some(other)
        }
        Broken::TreasuryNowhere => {
            let nowhere = Keypair::new().pubkey();
            ix.accounts[S_TREASURY].pubkey = nowhere;
            Some(nowhere)
        }
        Broken::TreasuryBlocked => {
            let t = w.treasury;
            w.set_can_receive_sol(&t, false);
            None
        }
    }
}

/// Everything of an account a program can change: lamports, data, owner, executable. `None`:
/// nothing exists there. (The runtime's own `rent_epoch` bookkeeping is left out.)
fn content(w: &World, key: &Pubkey) -> Option<(u64, Vec<u8>, Pubkey, bool)> {
    w.svm.get_account(key).filter(|a| a.lamports > 0).map(|a| (a.lamports, a.data.clone(), a.owner, a.executable))
}

fn broken_for(asset: u8) -> Vec<Broken> {
    if asset == ASSET_USDC {
        vec![Broken::VaultAbsent, Broken::VaultFrozen, Broken::VaultWrong, Broken::VaultNotAToken, Broken::VaultNowhere, Broken::TreasuryWrong, Broken::TreasuryNowhere]
    } else {
        vec![Broken::TreasuryWrong, Broken::TreasuryNowhere, Broken::TreasuryBlocked]
    }
}

#[test]
fn a_claim_at_zero_fee_neither_needs_nor_touches_the_treasury() {
    let mut claims = 0;
    for asset in ASSETS {
        for direction in DIRECTIONS {
            for b in broken_for(asset) {
                // By the claimer's wallet and, in B, by the session key (which is swept).
                let signers: &[&str] = if direction == DIR_B { &["wallet", "session"] } else { &["wallet"] };
                for &by in signers {
                    let label = format!("asset {asset} direction {direction} {b:?} by the {by}");
                    let mut w = World::new();
                    ok(w.set_fee(0));
                    let (m, fx) = w.swap_at(asset, direction, &Terms::default(), Stage::Ready);
                    assert_eq!(w.swap(&fx.pda).unwrap().fee_bps, 0);
                    // The fee in force is the ceiling again by the time of the claim: it is the
                    // swap's own fee that makes the treasury unnecessary.
                    ok(w.set_fee(MAX_FEE_BPS));
                    let (wallet, secret) = claimer(&w, &m, &fx);
                    let signer = if by == "session" { fx.session.insecure_clone() } else { wallet };
                    let mut ix = w.call_ix(&m, &fx, &Call::Claim(secret), &signer.pubkey());
                    let stand_in = break_treasury(&mut w, &mut ix, b);
                    let treasury_before = (content(&w, &w.treasury), content(&w, &w.treasury_vault));
                    let stand_in_before = stand_in.map(|k| content(&w, &k));
                    let l = w.ledger(&m, &fx);
                    let session_before = w.lamports(&fx.session.pubkey());
                    let res = w.send(&[ix], &[&signer]);
                    assert!(res.is_ok(), "{label}: the claim failed: {}", err_string(&res));
                    let res = res.unwrap();
                    // Everything to the claimer's side; one payout; nothing parked.
                    let wallet_signed = by == "wallet";
                    // (The taker's side pays the transaction fee in B, with its wallet or its key.)
                    let moved = l.moved(&w, (direction == DIR_B) as u64, (direction == DIR_A) as u64, false);
                    let want = claim_moves(direction, 0);
                    if !wallet_signed {
                        assert_eq!(w.lamports(&fx.session.pubkey()), 0, "{label}: the key is swept");
                        assert!(session_before > 0);
                    }
                    assert_eq!(moved, want, "{label}");
                    let s = w.swap(&fx.pda).unwrap();
                    assert_eq!((s.state, s.outcome, s.owed_treasury, s.owed_taker, s.owed_maker), (DONE, 8, 0, 0, 0), "{label}");
                    assert!(logged_events(&res, "PayoutParked").is_empty(), "{label}: nothing is parked");
                    let ev = &logged_events(&res, "Claimed")[0];
                    let paid = u64::from_le_bytes(ev[105..113].try_into().unwrap());
                    let fee = u64::from_le_bytes(ev[113..121].try_into().unwrap());
                    assert_eq!((paid, fee), (if direction == DIR_A { AMOUNT } else { AMOUNT + D }, 0), "{label}");
                    // No treasury account, real or stand-in, changed by one byte or one lamport;
                    // nothing was created where nothing existed (no rent side effect).
                    assert_eq!((content(&w, &w.treasury), content(&w, &w.treasury_vault)), treasury_before, "{label}");
                    if let Some(k) = stand_in {
                        assert_eq!(Some(content(&w, &k)), stand_in_before, "{label}: the stand-in");
                    }
                    // The swap is as closable as any other.
                    let closer = if direction == DIR_A { fx.taker.insecure_clone() } else { m.operator.insecure_clone() };
                    ok(w.call(&m, &fx, &Call::CloseSwap, &closer));
                    assert!(w.swap(&fx.pda).is_none(), "{label}");
                    claims += 1;
                }
            }
        }
    }
    assert_eq!(claims, 7 * 3 + 3 * 3);
}

#[test]
fn with_a_fee_the_same_broken_treasury_is_refused_or_parks_as_before() {
    // The contrast: the same instructions on a swap that carries 5 bps. A fixed address that is
    // wrong or missing is refused; a destination that cannot receive parks the fee; the claim
    // itself never depends on the treasury's state (SPEC 4.5). Nothing here changed.
    let fee = fee_of(AMOUNT, 5);
    for asset in ASSETS {
        for direction in DIRECTIONS {
            for b in broken_for(asset) {
                let label = format!("asset {asset} direction {direction} {b:?}");
                let mut w = World::new();
                let (m, fx) = w.swap_at(asset, direction, &Terms::default(), Stage::Ready);
                // Lowering the fee afterwards does not make the swap's fee go away.
                ok(w.set_fee(0));
                let (signer, secret) = claimer(&w, &m, &fx);
                let mut ix = w.call_ix(&m, &fx, &Call::Claim(secret), &signer.pubkey());
                break_treasury(&mut w, &mut ix, b);
                let res = w.send(&[ix], &[&signer]);
                let usdc = asset == ASSET_USDC;
                match b {
                    Broken::VaultAbsent => assert!(is_err(&res, "WrongAsset"), "{label}: {}", err_string(&res)),
                    Broken::VaultWrong | Broken::VaultNotAToken | Broken::VaultNowhere => {
                        assert!(is_err(&res, "Unauthorized"), "{label}: {}", err_string(&res))
                    }
                    Broken::TreasuryWrong | Broken::TreasuryNowhere if !usdc => {
                        assert!(is_err(&res, "Unauthorized"), "{label}: {}", err_string(&res))
                    }
                    // USDC: the fee goes to the token vault; the `treasury` slot is not read.
                    Broken::TreasuryWrong | Broken::TreasuryNowhere => {
                        ok(res);
                        assert_eq!((w.tokens(&w.treasury_vault), w.swap(&fx.pda).unwrap().owed_treasury), (fee, 0), "{label}");
                    }
                    Broken::VaultFrozen | Broken::TreasuryBlocked => {
                        let res = ok(res);
                        let s = w.swap(&fx.pda).unwrap();
                        assert_eq!((s.state, s.owed_treasury), (DONE, fee), "{label}: the fee is parked");
                        assert_eq!(logged_events(&res, "PayoutParked").len(), 1, "{label}");
                    }
                }
            }
        }
    }
}

#[test]
fn the_60_day_split_is_not_the_fee_and_is_unchanged_at_zero() {
    for asset in ASSETS {
        for fee in [0u16, 5] {
            let mut w = World::new();
            ok(w.set_fee(fee));
            let (m, fx) = w.swap_at(asset, DIR_A, &Terms::default(), Stage::Noticed);
            assert_eq!(w.swap(&fx.pda).unwrap().fee_bps, fee);
            let (session, op, stranger) = (fx.session.insecure_clone(), m.operator.insecure_clone(), w.stranger.insecure_clone());
            ok(w.call(&m, &fx, &Call::Refund(fx.s_t), &session));
            ok(w.call(&m, &fx, &Call::Withhold(fx.notice), &op));
            ok(w.set_fee(5 - fee));
            w.warp(SPLIT_SECS);
            let l = w.ledger(&m, &fx);
            ok(w.call(&m, &fx, &Call::SplitDeposit, &stranger));
            let half = D / 2;
            assert_eq!(l.moved(&w, 0, 0, false), Moved { taker: (D - half) as i128, treasury: half as i128, ..Moved::default() }, "asset {asset} fee {fee}");
            assert_eq!(w.swap(&fx.pda).unwrap().state, DONE);
        }
    }
}

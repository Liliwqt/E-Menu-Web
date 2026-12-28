# E-Menu AI Assistant — web live test

28 December 2026 · based on `b6cd5ecd`. Existing subscription and role checks apply. Public policies remain drafts. No native app change.

## Walk through a conversation

Open **Ask AI Assistant** at the top right or **More → AI Assistant** on a phone. Check the branch in the header. The examples below use demo data, including an existing Drinks category.

1. **Check and correct stock.** Ask “How many coffees are left?” Choose **Medium** if asked. Say “Add 5 more”, then “Actually 3”. Check the replacement preview for the branch, product, size, unit and new total. Choose **Cancel** or **Confirm stock change**. A separate explicit “yes” also works. “Remove 2 medium coffees” subtracts two; “Set medium coffee stock to 8” replaces the total.
2. **Create a product.** Say “Create a product”. Answer the questions with “Mango Tea”, “Drinks” and “95”. Review and choose **Confirm menu change**. The product starts unavailable with one Medium size, no surcharge and zero units. Creation does not count as permission to stock it or offer it for sale.
3. **Guide a sequence.** Say “Add 6 medium Mango Tea then make it available then set its price to 105”. Review and confirm the six units. Choose **Next step** to see the availability preview, confirm it, then review and confirm the new base price. Each step is a separate save. **Cancel** stops the remaining steps; it does not undo earlier saves. Use up to three menu or stock changes separated by “then”.
4. **Check an order.** Ask “Show the latest order” or “Show order #123E4567”, then “Is it paid?” or “Items”. This reads the current branch’s loaded Orders feed, not the payment provider. A customer-reported QR payment is unverified. Check the merchant account before handing over goods. Ambiguous orders need clarification; use Orders for the full list when more than six item lines are present.
5. **Personalize the chat.** Try “Call me Jo”, “Hello”, “Keep it short” for shorter order summaries, “Detailed replies”, “Forget my name” or “Reset preferences”. These preferences are in memory, not account changes. A nickname can also personalize a shift briefing locally.
6. **Use optional voice.** Open **Voice options**. If supported, choose English, Filipino or Cebuano and select **Start dictation**. Review the editable draft and press **Send** yourself. Even a spoken “yes” does not submit. The browser may send audio to its speech service; avoid private details. **Read reply aloud** requires a local English voice. If unavailable or microphone access is denied, type instead.

Stock and menu requests work before the first sale. Analysis still needs order data. Ask “How are sales?” or use the existing reporting tools. The What-if simulator is for analysis, not changes. Clear its draft to return to regular chat.

## Permission and recovery

- Existing plan and role gates remain. Assistant operations require an active owner or manager on an eligible Premium branch, including qualifying trials. Analysis and manual stock permissions remain separate. Staff and enrolled devices cannot use assistant writes.
- A lookup does not create a preview. A change requires a five-minute server preview, then explicit confirmation. Check the proposed change, not just the conversational wording. A correction replaces the prior preview. Expired or stale previews require a fresh request.
- **If a save response is lost, use Retry same save.** It resends the same confirmed ID. If the server already saved it, the original receipt comes back without a second change. If the first request never arrived, retry can complete the original save while its preview is valid. Closing and reopening the drawer on the same page retains the retry. After reload, navigation or an access change, check menu or stock history before asking again.
- There is no general browser automation, background execution or blanket approval. No order edits, payment collection, refunds, deletions, category creation, unit conversion or cross-branch transfers. Use one tracked size per stock change, whole counts from 0 to 1,000,000, and base prices from ₱0 to ₱1,000,000 with up to two decimals. Existing size modifiers are preserved; combined prices are checked. Availability requires positive stock to turn on.

## Implementation boundaries

Recognized requests use local matching and authenticated branch services. Prompts are in English; some common Tagalog, Cebuano and mixed stock phrases are supported, not unrestricted translation. Unrecognized questions can go to the analysis service when order data exists. Do not put secrets in chat. Local operation exchanges, order summaries, preferences and personalized one-click reports are excluded from subsequent model conversation history. A model stock hint is untrusted: the client resolves the current item and checks quantities against the request. Model text cannot authorize a write or serve as a receipt.

The stock and catalog endpoints are `POST /api/inventory/assistant/{preview,confirm,cancel}` and `POST /api/inventory/assistant/catalog/{preview,confirm,cancel}` respectively. Each domain keeps one private preview per actor and branch. A new change preview replaces that slot and prunes expired entries opportunistically; expiry is enforced even without cleanup. The server rechecks membership, entitlement, maintenance, lifecycle and the observed target in the transaction. A successful change commits data, actor, history and a private retry receipt together. Clients cannot read or write private previews or receipts directly.

Before wider use, measure root transaction size, contention and receipt growth at realistic load. Validate live model behavior separately, and check speech availability, privacy and permissions on actual target browsers and Android WebView. Local browser checks simulate speech, identity and model responses; they do not validate microphone hardware, recognition accuracy or a live provider.

## Repeat the local checks

Use a **disposable loopback** Firebase Realtime Database emulator on `127.0.0.1:9000`. These tests overwrite demo namespaces and install local rules. Do not use production credentials. From the web worktree, with web dependencies and a Python environment containing backend test dependencies:

```sh
export FIREBASE_DATABASE_EMULATOR_HOST=127.0.0.1:9000
npm test -- --test-isolation=none
npm run build
(cd agent-core && FIREBASE_DATABASE_URL='http://127.0.0.1:9000/?ns=demo-menu-kiosk-default-rtdb' PYTHONPATH=src python -m pytest -q --tb=short)
```

After backend tests finish, start the simulated API in another terminal:

```sh
cd agent-core
FIREBASE_DATABASE_EMULATOR_HOST=127.0.0.1:9000 PYTHONPATH=src python -m uvicorn tests.integration.ai_browser_server:app --host 127.0.0.1 --port 8092
```

Run `node scripts/verify-ai-security.mjs` from the web worktree. `PLAYWRIGHT_MODULE`, `BROWSER_PATH` and `AI_ARTIFACTS` can point to local Playwright, a Chromium-compatible browser and a private screenshot directory. The script starts a temporary portal on loopback port 5189. Stop the API and emulator when done.

**Local results:** 278 web tests (21 suites, none skipped), 577 backend tests including eight emulator integrations, production web build and Brave browser checks passed. Expected denials exercise database rules. The build reports the existing mixed-import warning for `lifecycleApi.js`; two backend deprecation warnings remain. The browser checks cover role and branch loss, late responses, report modes, history isolation, size clarification, corrections, cancellation, stale stock, zero-stock refusal, three independent approvals, lost stock and catalog responses, read-only orders and simulated voice. The ignored `verification/assistant-local/` directory contains six 390 × 844 screenshots plus browser, web test and build logs. No real provider, device installation or production data was used.

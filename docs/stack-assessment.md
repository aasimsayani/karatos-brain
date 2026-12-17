# Stack assessment

Before a store's first call, and again when it signs, we need to know what KaratOS does with the systems it already runs. The stack assessment answers that from the catalog. It lives in [`packages/core/src/stack-assessment.ts`](../packages/core/src/stack-assessment.ts) and has two front ends: `npm run assess` for onboarding, and the website's [Check your systems](https://karatos.app/check/) page.

## What it reads

- **Names.** Whatever the owner calls their systems: "QBO", "Google Drive", "Quo", "TikTok LIVE", "our Shopify store". Each name is matched against every catalog id and name, the part of a name before a parenthesis, the names inside one ("formerly OpenPhone"), and `STACK_ALIASES`. Filler words such as "app" or "POS" are dropped on a second try, and a unique whole-word part of a name matches last. A name that fits several systems ("Edge") matches none and lists the candidates.
- **The storefront.** `--url` reads the store's public home page once: a plain GET with no cookies, at most 2 MB, 15 seconds and three redirects, each checked again. Hosts that resolve to a private, loopback or link-local address are refused. `STACK_FINGERPRINTS` find the tools the page loads (Shopify, Wix, WooCommerce, Klaviyo, Attentive, Afterpay, Affirm, the Meta, TikTok, Google and Pinterest tags, review and chat widgets) and the channels it links to (Etsy, eBay, Amazon, TikTok, TikTok Shop, Instagram, Whatnot). Tools that aren't on the map, such as Google Tag Manager or Lovable, are reported as "not on the map". Where the machine can't resolve the store's host (a sandbox behind a proxy), save the page and pass it with `--html`.

## What it says

| Tier | Meaning |
| --- | --- |
| Ready, run live | A built connector that has run on a real account (`liveCheckedOn`) |
| Built, first live check | A built connector, tested on a sandbox or samples. This store is its first live run, so check synced numbers against the system |
| Through its exports | No API, but its exports come in through a built file route (`inventory_pos`, `sftp_exports`, `bank_statements`, `imap_email`, `supplier_invoices`) |
| Needs a partnership | Reachable only with the vendor's approval |
| On the map, to build | A reachable API or format with no connector yet |
| Set aside | Deferred in the catalog |
| Not on the map | Unknown. Find out what it is and add it to the catalog |

A system that needs a partnership or a connector still brings data on day one when its kind has a built file route: a TikTok Shop store's orders come in through its exports until a connector exists.

From the tiers it works out:

- **Day-one coverage:** the share of named and detected systems whose data arrives on day one, and the departments that get data.
- **Plays** (`STACK_PLAYS`): 14 things systems read together can do, such as matching cash to the bank, matching payouts to sales, repricing from spot, pricing each channel after its fees, judging ads by sales and live-selling recaps. Each is ready on day one, ready once a connector is built, or missing a system, with the cheapest system to add (Metals-API's free key for repricing, for example).
- **A spin-up plan** in four phases: connect the built connectors (system of record first, then payments, the bank and the books, then everything that explains them), bring in exports, file partnerships and build tickets, and add unknown systems to the map.
- **What to collect:** every setting the built connectors need, by name, with its kind and description from `secrets/manifest.json`. Never values. Secrets go into the host's secret store.
- **A first `instance.env`:** `INSTANCE_NAME`, `ORGANIZATION_ID`, the integrations to turn on in order (commented, so they're added one at a time as their settings land) and the departments with data.

## Running it

```bash
npm run assess -- --systems "Square, QuickBooks, Quo" --url examplejewelers.com --business "Example Jewelers" --out ./onboarding
npm run assess -- --file systems.txt --json     # one system per line, # for comments
```

Exit 0 means the report was written; 2 means a bad argument or a storefront that couldn't be read. Department names show when the workspace packages are built (`npm run typecheck` builds them); otherwise the report uses department ids.

The output belongs in the client's private instance repo, never this one: it names the client's systems.

## The website check

`/check/` (`site/check.ts`) turns the same catalog, aliases and plays into a small table at build time, and a short script answers in the browser, so nothing a visitor types leaves the page. The address bar keeps the list (`?systems=`) so a filled-in check can be shared. A test runs the page's script against `assessStack` on hand-picked stacks and 300 random ones, so the page and the onboarding report never disagree.

## Keeping it current

- A new catalog system is matched by name automatically. Add an alias only for a name the catalog doesn't carry.
- A new fingerprint needs a pattern that only that tool's own script or link can produce.
- A play names catalog ids or domains; a test fails if it names an id that isn't in the catalog.

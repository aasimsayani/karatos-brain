# The gift card desk

A gift card sold in December is a sale still to come. The holder comes in to spend it, and usually spends more than the
card while there. Until then the balance sits on the store's books. The gift card desk shows:

- how many cards the store sells and through which channel, with the holiday window called out;
- how much balance is outstanding and how old it is;
- how many cards get redeemed, by the month they were sold;
- what holders spend above the card when they come in (the measured uplift);
- how long cards take to be spent;
- the cards still unredeemed after `GIFT_CARD_NUDGE_DAYS`, and what a reminder is worth.

It is worked out from what the instance already ingests:

- the sales (`sale.completed`), whose lines say when one is a gift card (`giftCard`), and whose payments say when a
  card paid for a visit (`gift_card`);
- Squarespace's orders (`order.updated`), whose lines carry the line type `GIFT_CARD`;
- the redemptions the sales department records from those payments (`sale.credit_redeemed`), with the card's keyed
  reference when the system names the card;
- the identity links that match a customer across systems (`customer.identity`, `customer.touch`).

No connector asks for a new scope for it. KaratOS **never issues, reloads, adjusts or deactivates a card, and sends
nothing**. Every next step is a suggestion for a person to act on. The gift card writes the store and point of sale
connectors declare (`issue_gift_card`, `adjust_gift_card`, `deactivate_gift_card` for Shopify and Square) stay behind
the write gate, turned down, and a test checks that.

## Which systems show gift cards

| System | Cards sold | Cards spent | How |
| --- | --- | --- | --- |
| [Shopify](integrations/shopify.md) | Yes | Yes | An order line's `isGiftCard` ([LineItem](https://shopify.dev/docs/api/admin-graphql/latest/objects/LineItem); the REST [order](https://shopify.dev/docs/api/admin-rest/latest/resources/order)'s `line_items[].gift_card` in the webhooks), and the order's successful `SALE` or `CAPTURE` transactions through the `gift_card` gateway ([OrderTransaction](https://shopify.dev/docs/api/admin-graphql/latest/objects/OrderTransaction)), all under `read_orders` |
| [Square](integrations/square.md) | Yes | Yes | An order line whose `item_type` is `GIFT_CARD` ([OrderLineItemItemType](https://developer.squareup.com/reference/square/enums/OrderLineItemItemType)), and a `SQUARE_GIFT_CARD` tender |
| [Lightspeed X-Series](integrations/lightspeed.md) | Yes | Yes | A sale line with a `gift_card_number` ([sales](https://x-series-api.lightspeedhq.com/docs/sales_101)); the number itself is never kept. A gift card payment type |
| [Point-of-sale exports](integrations/inventory_pos.md) and [SFTP exports](integrations/sftp_exports.md) | Yes | Yes | The export's gift card columns: the card number sold, its recipient, the card number used and the amount paid with it. The card number is kept only as a keyed reference under `CUSTOMER_REF_KEY` |
| [Squarespace](integrations/squarespace.md) | Yes | No | A paid order's `GIFT_CARD` line. Squarespace's orders don't say when a card is spent |
| [WooCommerce](integrations/woocommerce.md), [BigCommerce](integrations/bigcommerce.md), [Clover](integrations/clover.md) | No | Yes | A payment whose method reads as a gift card. Their orders don't mark a gift card sold |

Lightspeed Retail (R-Series), Wix, Etsy, Amazon, eBay, Whatnot, WatchTraderHub, Cin7 and Acumatica JewelShop say
nothing about gift cards. When one is connected, the desk names it under `missing` and `coverage.blind`, so a card
sold or spent there is never taken for none.

Each system's own gift card API (Shopify's `GiftCard`, Square's gift card activities, Lightspeed X-Series' gift cards)
needs a scope KaratOS doesn't ask for (`read_gift_cards`, `GIFTCARDS_READ`, `gift_cards:read`). The desk reads cards
from sales instead, so a card's balance is what the store's own sales say was spent from it. A card adjusted or
reloaded in the platform's admin isn't seen.

## Matching a redemption to its card

A visit paid with a gift card is matched to the card it spent, oldest redemption first:

1. **By the card**, when the system names it (a point-of-sale export's card number, as a keyed reference). A card
   reference that matches no card sold in the history read is unmatched: a card sold before then.
2. **By the recipient**: the oldest card with a balance whose recipient is the customer.
3. **By the buyer**: the oldest card with a balance the customer bought for no one else.
4. **By allocation**: the oldest card with a balance, from the same system first, that isn't someone else's. A big
   redemption spills into the next card.

What no card can take is counted under `redemption.unmatched` and named under `missing`. Days to first redemption is
also given from the cards matched by the card, recipient or buyer alone (`daysToFirst.observed`), since an allocated
match doesn't say when that card was spent.

## The report

`GET /v1/gift-cards` needs the instance API key. The support key gets 403, because the desk is worked out from the
store's own customers. No key gets 401, and any other method gets 405. An instance with no gift card desk answers 503.

The response is `{ "giftCards": { ... }, "coverage"? }` with:

- **`issued`**: cards sold in the `last30`, `last90` and `last365` days (`{ cards, valueCents }`), `byMonth` (the last
  13 months), `byChannel` (the last year, biggest first) and `holidays`: the last three holiday windows (November 15
  to December 31), each with `cards`, `valueCents`, `inProgress` and `shareOfYear` (the share of that year's cards
  sold in the window).
- **`outstanding`**: the cards with a balance, the `balanceCents`, the part of it on holiday cards, and `buckets` by
  age since sale: 0 to 30 days, 31 to 90, 91 to 180, 181 days to a year, and over a year.
- **`redemption`**: `byIssueMonth` (cards sold each month and how many have been redeemed, by count and by value),
  `overall`, `byMethod` (how each card's first redemption was matched) and `unmatched`.
- **`spendOver`**: on the last year's redemption visits with a known total, what was spent above the card: the
  `medianCents`, the `totalCents`, the `cardCents` spent from cards on them, and `ratio` (spend over per dollar of
  card). A sale's total less the gift card spent on it, and less any gift card bought in the same sale, never below 0.
- **`daysToFirst`**: days from sale to first redemption, the median and the 75th percentile, and `observed`.
- **`unredeemed`**: the cards never redeemed and `GIFT_CARD_NUDGE_DAYS` or more old: `cards`, `balanceCents`, the
  `holiday` ones, how many have a holder the store knows (`holderKnown`), and `items`, biggest balance first. Each
  item has `id` (`gc_` and a digest of its system and card, so it is stable), `system`, `issuedAt`, `ageDays`,
  `channel`, `amountCents`, `balanceCents`, `holiday`, `holderRef` (the recipient's keyed reference, else the
  buyer's), `holderKnown`, `cardRef`, `valueCents`, `formula`, `why`, `nextStep` and `eventIds`.
- **`nudge`**: what reminding those holders is worth, with its `formula`.
- **`coverage`**: the connected systems and what each says about gift cards (`systems`), and the connected ones that
  say nothing (`blind`).
- `settings` (`nudgeDays`), `rates`, `missing`, `notes` and `text`.

When nothing that reports gift cards is connected, every figure is `null` with the not-connected wording, never 0
([Not connected, never 0](coverage.md)). With a connected system and nothing sold or spent, the text says it is a real
0: "Gift card desk: 0 gift cards sold or spent in the last three years."

## The value of nudging

```
value     = unredeemed balance × redemption rate × (1 + spend over the card)
new money = unredeemed balance × redemption rate × spend over the card
```

The **redemption rate** is the store's own once it has history: of the cards that reached `GIFT_CARD_NUDGE_DAYS`
unredeemed and were followed 90 days more, the share redeemed in those 90 days, from 10 such cards. Until then it is
the named planning rate `giftCardNudge`, **25%** of reminded holders spending the card. The **spend over the card** is
the store's own `spendOver.ratio` from 10 redemption visits, else the planning **40%**. Each figure says which it is
(`rateFrom`, `upliftFrom`: `store` or `default`).

`value` is the card redeemed and the spend above it; `new money` is only the spend above it, since the card itself was
paid for when it was sold.

## The brief, the money list, audiences, ask and Slack

- **Daily brief.** A **Gift cards** section (`brief.giftCards`) shows when cards sold in a holiday window are still
  unredeemed past `GIFT_CARD_NUDGE_DAYS`: one line with those cards, all cards past the age and what nudging them is
  worth with its formula, then up to three holiday cards, each with its next step. Otherwise there is none; with
  nothing that reports gift cards connected it is left out.
- **Money list.** A `gift_card_nudge` entry for each of the 10 biggest cards past the nudge age, keyed by the card so
  its id is stable and marking it done hides it. Its base is the balance × (1 + spend over the card), its rate the
  desk's redemption rate. [Money list results](money-list-results.md) credit it with a redemption by that card or by
  its holder within `MONEY_RESULT_DAYS` of the mark: the whole sale, the card and the spend over it.
- **Audiences.** "Gift card holders yet to visit" lists the recipients of cards not yet spent who haven't bought since,
  only with their consent on record, as occasions are, and with every exclusion and export rule of the
  [audiences](audiences.md). A card known only by its buyer isn't the buyer's to spend, so it isn't in it.
- **Ask.** "How are gift cards doing?" and "How much gift card balance is outstanding?" go to the desk; the second leads
  with the balance by age. The answer carries the desk with no holder or card reference, and its figures are cited
  facts. A question about syncing still goes to sync health. See [ask](ask.md).
- **Slack.** A request about gift cards gets the desk in counts and dollars only, never a customer, a card or a
  reference.

## The balance is a liability

An outstanding gift card balance is a liability on the store's books until it is spent: the money is the holder's. How
long it can stay there before unclaimed property (escheat) rules apply, and whether a card can expire or carry fees,
varies by state. The desk shows the balance and its age to help the store see it. This is information only, not legal
or accounting advice; the store's accountant knows its state's rules.

## Settings

| Setting | Default | What it is |
| --- | --- | --- |
| `GIFT_CARD_NUDGE_DAYS` | `30` | Days, 7 to 180, after a card is sold unredeemed before the desk lists it to nudge |

[Threshold calibration](thresholds.md) suggests `GIFT_CARD_NUDGE_DAYS` from the store's own days to first redemption.

## Retention

Everything the desk reads survives [raw-data retention](architecture/data-retention.md): a sale line keeps that it is a
gift card, its card's keyed reference and its recipient's keyed reference; a Squarespace order line keeps its type,
quantity and price; and the redemptions are signals, which are kept. Never a card number, a name or a contact detail.

- Sales pace recovers sales on more storefronts. The Wix connector reads abandoned checkouts (Query Abandoned Checkouts,
  with the Read Orders permission orders already need) as `checkout.abandoned`, in the Shopify connector's shape, with no
  contact details or checkout link; one Wix marks recovered is completed. A checkout whose buyer bought since on any
  linked storefront counts as come back.
- Orders waiting on payment are read in each system's own words: Shopify, Wix, WooCommerce, BigCommerce (by status id,
  including Incomplete), Square (open with money due, from a new `amountDueCents` on its `order.updated`), Clover,
  Squarespace, eBay, Amazon, Etsy and Whatnot. Marketplace and register orders get a next step that fits them, and the
  list counts orders paid since they waited (`paidSince`).
- BigCommerce, WooCommerce, Square, Clover, Squarespace and the marketplaces are not read for abandoned checkouts; the
  docs say why for each.

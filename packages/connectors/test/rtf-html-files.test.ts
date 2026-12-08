import { afterEach, describe, expect, it, vi } from "vitest";
import { FILE_CONTENT_EXTENSIONS } from "@karatos/core";
import { syntheticDocx, syntheticHtml, syntheticPdf, syntheticRtf, statementPage, SYNTHETIC_HIDDEN_TEXT } from "@karatos/connector-testkit";
import { characterReference, fileContentText, htmlString, htmlText, isRtf, NAMED, RTF_MAX_DEPTH, RTF_MAX_UC, RTF_MAX_WORD, rtfText, sniffFileBytes } from "../src/index.js";

/**
 * The RTF and HTML readers behind file search, and the sniffing that keeps a
 * file whose bytes aren't what its name says to its name. Every file is
 * built in the test from synthetic text: the ordinary ones with the test
 * kit's builders, the hostile ones (deep nesting, huge \bin counts,
 * unterminated tags, reference floods) by hand.
 */

const enc = (text: string) => new TextEncoder().encode(text);
const latin1 = (text: string) => Uint8Array.from(text, (c) => c.charCodeAt(0));
const rtf = (body: string, max = 10_000) => rtfText(latin1(body), max);
const html = (body: string, max = 10_000) => htmlText(enc(body), max);
/** Runs `fn` and says how long it took, so a reader that went quadratic on a hostile file shows. */
const timed = <T>(fn: () => T): [T, number] => {
  const start = performance.now();
  const out = fn();
  return [out, performance.now() - start];
};

afterEach(() => vi.unstubAllGlobals());

describe("file formats", () => {
  it("reads .rtf, .html and .htm files", () => {
    expect(FILE_CONTENT_EXTENSIONS).toMatchObject({ rtf: "rtf", html: "html", htm: "html" });
    for (const ext of ["xhtml", "mht", "mhtml", "shtml", "svg"]) expect(Object.hasOwn(FILE_CONTENT_EXTENSIONS, ext), ext).toBe(false);
  });
});

describe("sniffFileBytes", () => {
  it("tells formats by their first bytes", () => {
    const bytes = (...b: number[]) => Uint8Array.from(b);
    expect(sniffFileBytes(syntheticPdf([statementPage([[[72, "x"]]])]))).toBe("pdf");
    expect(sniffFileBytes(syntheticDocx(["x"]))).toBe("zip");
    expect(sniffFileBytes(bytes(0x50, 0x4b, 0x05, 0x06, 0, 0))).toBe("zip");
    expect(sniffFileBytes(bytes(0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0))).toBe("ole");
    expect(sniffFileBytes(bytes(0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe2))).toBe("text");
    for (const image of [bytes(0x89, 0x50, 0x4e, 0x47), bytes(0xff, 0xd8, 0xff, 0xe0), enc("GIF89a"), bytes(0x49, 0x49, 0x2a, 0), bytes(0x4d, 0x4d, 0, 0x2a), enc("RIFF....WEBP")]) expect(sniffFileBytes(image)).toBe("image");
    for (const other of [bytes(0x1f, 0x8b, 8), bytes(0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c), enc("Rar!\u001a\u0007")]) expect(sniffFileBytes(other)).toBe("binary");
    expect(sniffFileBytes(syntheticRtf(["x"]))).toBe("rtf");
    expect(sniffFileBytes(enc("<p>x</p>"))).toBe("text");
    expect(sniffFileBytes(enc("BMW price list"))).toBe("text");
    expect(sniffFileBytes(new Uint8Array())).toBe("text");
  });

  it("calls bytes with a NUL in the first 1,024 binary, unless they start with a UTF-16 byte-order mark", () => {
    const nul = (at: number) => {
      const b = enc("a".repeat(2000));
      b[at] = 0;
      return b;
    };
    expect(sniffFileBytes(nul(0))).toBe("binary");
    expect(sniffFileBytes(nul(1023))).toBe("binary");
    expect(sniffFileBytes(nul(1024))).toBe("text");
    expect(sniffFileBytes(Uint8Array.from([0xff, 0xfe, 0x3c, 0, 0x70, 0]))).toBe("text");
    expect(sniffFileBytes(Uint8Array.from([0xfe, 0xff, 0, 0x3c, 0, 0x70]))).toBe("text");
  });

  it("knows RTF after a byte-order mark and white space, within the first 1,024 bytes", () => {
    expect(isRtf(enc("{\\rtf1 x}"))).toBe(true);
    expect(isRtf(enc("\ufeff \r\n\t{\\rtf1"))).toBe(true);
    expect(isRtf(enc(`${" ".repeat(1023)}{\\rtf1`))).toBe(true);
    expect(isRtf(enc(`${" ".repeat(1024)}{\\rtf1`))).toBe(false);
    for (const not of ["{\\rt", "{ \\rtf1", "\\rtf1", "x{\\rtf1", "{\\RTF1", ""]) expect(isRtf(enc(not)), not).toBe(false);
  });
});

describe("rtfText", () => {
  it("reads a word processor's file: the body, never its font, color and style tables, document information or pictures", () => {
    const text = rtfText(syntheticRtf(["Appraisal for a sapphire ring", "Insured at replacement value"]), 1000);
    expect(text).toBe("Appraisal for a sapphire ring\nInsured at replacement value");
    expect(text).not.toContain(SYNTHETIC_HIDDEN_TEXT);
    expect(rtfText(syntheticRtf(["Caf\u00e9 \u2013 \u201cquoted\u201d \ud83d\udc8e"]), 1000)).toBe("Caf\u00e9 \u2013 \u201cquoted\u201d \ud83d\udc8e");
    expect(rtfText(syntheticRtf(["Caf\u00e9 cr\u00e8me"], { escape: "hex" }), 1000)).toBe("Caf\u00e9 cr\u00e8me");
  });

  it("reads headers and footers after the body, each under its label, each line once", () => {
    const file = syntheticRtf(["Body"], { headers: ["Sample Jewelers", "Sample Jewelers"], footers: ["Page"] });
    expect(rtfText(file, 1000)).toBe("Body\n\nHeader:\nSample Jewelers\n\nFooter:\nPage");
    expect(rtf("{\\rtf1 {\\headerl Left}{\\headerr Right}{\\footerf First}Text\\par}")).toBe("Text\n\nHeader:\nLeft\nRight\n\nFooter:\nFirst");
    // A header's text doesn't run into the body around it.
    expect(rtf("{\\rtf1 Be{\\header Head\\par}fore\\par}")).toBe("Before\n\nHeader:\nHead");
  });

  it("decodes \\'hh in the document's code page: 1252 by default, the one \\ansicpg names, Mac Roman, and double-byte ones", () => {
    expect(rtf("{\\rtf1\\ansi caf\\'e9 \\'96 \\'93q\\'94 \\'80}")).toBe("caf\u00e9 \u2013 \u201cq\u201d \u20ac");
    expect(rtf("{\\rtf1\\ansi\\ansicpg1251 \\'cf\\'f0\\'e8\\'e2\\'e5\\'f2}")).toBe("\u041f\u0440\u0438\u0432\u0435\u0442");
    expect(rtf("{\\rtf1\\ansi\\ansicpg1250 \\'8a}")).toBe("\u0160");
    expect(rtf("{\\rtf1\\ansi\\ansicpg932 \\'82\\'a0\\'82\\'a2}")).toBe("\u3042\u3044");
    expect(rtf("{\\rtf1\\mac \\'8e}")).toBe("\u00e9");
    // A code page the reader doesn't know is read as 1252; so is a bare \ansicpg.
    expect(rtf("{\\rtf1\\ansicpg437 \\'e9}")).toBe("\u00e9");
    expect(rtf("{\\rtf1\\ansicpg \\'e9}")).toBe("\u00e9");
    // Bytes past ASCII written as themselves are in the code page too.
    expect(rtf("{\\rtf1\\ansicpg1252 caf\u00e9}")).toBe("caf\u00e9");
    // A half-written or bad escape is passed over.
    expect(rtf("{\\rtf1 a\\'zzb\\'4}")).toBe("azzb4");
  });

  it("reads \\uN as a UTF-16 unit and passes over the \\ucN fallback characters after it, scoped to the group", () => {
    expect(rtf("{\\rtf1 \\u8364?5}")).toBe("\u20ac5");
    expect(rtf("{\\rtf1\\uc0 \\u8364 5}")).toBe("\u20ac5");
    expect(rtf("{\\rtf1\\uc2 \\u8364\\'80\\'80 5}")).toBe("\u20ac 5");
    expect(rtf("{\\rtf1\\uc2 \\u8364 E}x}")).toBe("\u20ac");
    expect(rtf("{\\rtf1 {\\uc3 x}\\u8364?y}")).toBe("x\u20acy");
    // A group inherits its parent's \uc.
    expect(rtf("{\\rtf1\\uc0 {\\u8364 x}}")).toBe("€x");
    // A bare \uc is \uc1.
    expect(rtf("{\\rtf1\\uc0 \\uc \\u8364?y}")).toBe("\u20acy");
    expect(rtf("{\\rtf1 \\u-10179?\\u-8704?}")).toBe("\ud83d\ude00");
    expect(rtf("{\\rtf1 \\u233\\{x}")).toBe("\u00e9x");
    // A fallback is a character, an escape or a symbol, never a group's edge.
    expect(rtf("{\\rtf1\\uc4 \\u233{b}c}")).toBe("\u00e9bc");
    // \uc is capped, and a lone surrogate is U+FFFD.
    expect(rtf(`{\\rtf1\\uc99 \\u233${"x".repeat(RTF_MAX_UC)}y}`)).toBe("\u00e9y");
    expect(rtf("{\\rtf1 \\u-10179?x}")).toBe("\ufffdx");
    expect(rtf("{\\rtf1 x\\u-8704?}")).toBe("x\ufffd");
    expect(rtf("{\\rtf1 \\u-8704?\\u-10179?}")).toBe("\ufffd\ufffd");
  });

  it("turns paragraphs, lines, tabs and table cells into lines, tabs and ' | '", () => {
    expect(rtf("{\\rtf1 One\\par Two\\line Three\\tab Four\\sect Five\\page Six}")).toBe("One\nTwo\nThree\tFour\nFive\nSix");
    expect(rtf("{\\rtf1 \\trowd Stone\\cell Carat\\cell\\row \\trowd Ruby\\cell 1.2\\cell\\cell\\row Inner\\nestcell x\\nestrow}")).toBe("Stone | Carat\nRuby | 1.2\nInner | x");
    expect(rtf("{\\rtf1 a\tb\r\nc}")).toBe("a\tbc");
    expect(rtf("{\\rtf1 One\\\nTwo\\\rThree}")).toBe("One\nTwo\nThree");
    expect(rtf("{\\rtf1 \\emdash\\endash\\bullet\\lquote x\\rquote\\ldblquote y\\rdblquote\\emspace\\enspace\\qmspace z}")).toBe("\u2014\u2013\u2022\u2018x\u2019\u201cy\u201d   z");
    expect(rtf("{\\rtf1 \\{braces\\} back\\\\slash non\\~breaking soft\\-hyphen non\\_breaking\\:x\\|y}")).toBe("{braces} back\\slash non breaking softhyphen non-breakingxy");
  });

  it("passes over ignorable destinations, the destinations it skips, and binary data", () => {
    expect(rtf("{\\rtf1 {\\*\\bkmkstart hidden}{\\*\\anything {nested hidden}}Shown}")).toBe("Shown");
    expect(rtf('{\\rtf1 {\\field{\\*\\fldinst HYPERLINK "https://example.test/"}{\\fldrslt Our site}}}')).toBe("Our site");
    for (const dest of ["fonttbl", "colortbl", "stylesheet", "listtable", "listoverridetable", "revtbl", "rsidtbl", "info", "pict", "object", "themedata", "colorschememapping", "datastore", "latentstyles", "generator", "xmlnstbl", "fldinst", "filetbl", "pgdsctbl", "listtext", "pntext", "xe", "tc", "template", "userprops", "docvar"]) {
      expect(rtf(`{\\rtf1 {\\${dest} hidden {inner hidden}}Shown}`), dest).toBe("Shown");
    }
    expect(rtf("{\\rtf1 {\\object\\objemb{\\*\\objdata 0102}{\\result Shown in a result}}After}")).toBe("After");
    // \binN passes over N bytes, braces and backslashes among them.
    expect(rtf("{\\rtf1 A\\par{\\pict\\bin5 }}{{\\ }C\\par}")).toBe("A\nC");
    expect(rtf("{\\rtf1 A\\bin3 xyzB}")).toBe("AB");
    expect(rtf("{\\rtf1 A\\bin-5 B}")).toBe("AB");
    expect(rtf("{\\rtf1 A\\bin B}")).toBe("AB");
  });

  it("passes over a huge \\bin count by ending the file, in constant time", () => {
    const [text, ms] = timed(() => rtf(`{\\rtf1 Before\\par{\\pict\\bin999999999999 ${"}".repeat(100_000)}After}`));
    expect(text).toBe("Before");
    expect(ms).toBeLessThan(1000);
  });

  it("keeps groups nested up to RTF_MAX_DEPTH, and passes over deeper ones without keeping state, in linear time", () => {
    const nested = (depth: number) => `{\\rtf1 ${"{".repeat(depth - 1)}deep${"}".repeat(depth - 1)} after}`;
    expect(rtf(nested(RTF_MAX_DEPTH))).toBe("deep after");
    expect(rtf(nested(RTF_MAX_DEPTH + 1))).toBe("after");
    // Inside a group too deep, words and escapes do nothing, \* included.
    expect(rtf(`{\\rtf1 ${"{".repeat(RTF_MAX_DEPTH)}\\*\\uc0\\ansicpg1251\\header\\par x${"}".repeat(RTF_MAX_DEPTH)}\\u233?\\'cf}`)).toBe("\u00e9\u00cf");
    const [text, ms] = timed(() => rtf(nested(500_000)));
    expect(text).toBe("after");
    expect(ms).toBeLessThan(2000);
    // Never closed: what came before is kept.
    expect(rtf(`{\\rtf1 kept\\par${"{".repeat(300_000)}lost`)).toBe("kept");
  });

  it("reads overlong control words and numbers without slowing down", () => {
    expect(rtf(`{\\rtf1 \\${"a".repeat(100_000)} text}`)).toBe("text");
    expect(rtf(`{\\rtf1 \\${"p".repeat(RTF_MAX_WORD)}ar after}`)).toBe("after");
    expect(rtf(`{\\rtf1 \\u${"9".repeat(100_000)}?x}`)).toHaveLength(2);
    expect(rtf("{\\rtf1 \\u00066?}")).toBe("B");
    // Digits past the tenth are passed over.
    expect(rtf(`{\\rtf1 \\u${"0".repeat(10)}66?x}`)).toBe("\u0000x");
    // Ten digits are read; 65666 is past 16 bits, so it wraps.
    expect(rtf("{\\rtf1 \\u0065666?}")).toBe("\u0082");
    const [text, ms] = timed(() => rtf(`{\\rtf1 ${"\\'41".repeat(300_000)}}`, 2_000_000));
    expect(text).toBe("A".repeat(300_000));
    expect(ms).toBeLessThan(2000);
  });

  it("reads a cut-short or unbalanced file as far as it goes, and stops at its own group's end", () => {
    expect(rtf("{\\rtf1 hello")).toBe("hello");
    expect(rtf("{\\rtf1 hello\\")).toBe("hello");
    expect(rtf("{\\rtf1 a}}} b {more}")).toBe("a");
    expect(rtf("junk before {\\rtf1 a}")).toBe("a");
    expect(rtf("")).toBe("");
  });

  it("counts each line end toward the character limit, so empty paragraphs can't run on", () => {
    expect(rtf(`{\\rtf1 ${"\\par ".repeat(100)}tail}`, 50)).toBe("");
    expect(rtf(`{\\rtf1 ${"\\par ".repeat(40)}tail}`, 50)).toBe("tail");
  });

  it("stops reading once the text passes the character limit", () => {
    const long = `{\\rtf1 ${Array.from({ length: 1000 }, (_, i) => `Line ${i}\\par `).join("")}}`;
    const text = rtf(long, 50);
    expect(text.length).toBeGreaterThan(50);
    expect(text.length).toBeLessThan(80);
    expect(text.startsWith("Line 0\nLine 1\n")).toBe(true);
  });
});

describe("htmlText", () => {
  it("reads a page's visible text: never its head, title, styles, scripts, comments or links' targets", () => {
    const text = htmlText(syntheticHtml("<h1>Bridal collection</h1><p>Hand-<b>set</b> pav&eacute; <a href='https://example.test/rings'>halo rings</a></p>"), 1000);
    expect(text).toBe("Bridal collection\nHand-set pav\u00e9 halo rings");
    expect(text).not.toContain(SYNTHETIC_HIDDEN_TEXT);
    expect(text).not.toContain("example.test");
  });

  it("fetches nothing a page names", async () => {
    const fetch = vi.fn(() => {
      throw new Error("no fetch");
    });
    vi.stubGlobal("fetch", fetch);
    const page = syntheticHtml(`<img src="https://example.test/a.png" alt="Alt text"><iframe src="https://example.test/f">frame</iframe><object data="https://example.test/o">obj</object><base href="https://example.test/"><link rel="import" href="https://example.test/i"><p>Shown</p>`);
    expect(await fileContentText("html", page, 1000)).toEqual({ text: "Shown", truncated: false });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("makes block elements lines, joins table cells with ' | ', and collapses white space", () => {
    expect(html("<div>One</div><div>Two<br>Three</div><ul><li>Four</li><li>Five</li></ul>Six")).toBe("One\nTwo\nThree\nFour\nFive\nSix");
    expect(html("<p>  spaced \n\t out  </p><span>in</span><em>line</em>")).toBe("spaced out\ninline");
    expect(html("<span>a</span> <span>b</span>")).toBe("a b");
    expect(html("<table><tr><th>Stone</th><th>Carat</th></tr><tr><td>Ruby</td><td> 1.2 </td><td></td><td> </td></tr><tr><td></td><td>x</td></tr></table>")).toBe("Stone | Carat\nRuby | 1.2\nx");
    expect(html("<pre>line one\nline  two</pre>after")).toBe("line one\nline two\nafter");
    expect(html("<pre><pre>a\nb</pre>\nc</pre>\nd")).toBe("a\nb\nc\nd");
    expect(html("</pre>a\nb")).toBe("a b");
    expect(html("<H2>Upper</H2><P>Case</P>")).toBe("Upper\nCase");
    expect(html("<textarea>Default &amp; text</textarea>after")).toBe("Default & text\nafter");
  });

  it("decodes numeric and the common named character references, once each", () => {
    expect(html("&lt;b&gt; &amp; &quot;q&quot; &apos;a&apos; &copy; &reg; &trade; &euro;5 &hellip; &mdash; &ndash; &lsquo;x&rsquo; &ldquo;y&rdquo;")).toBe("<b> & \"q\" 'a' \u00a9 \u00ae \u2122 \u20ac5 \u2026 \u2014 \u2013 \u2018x\u2019 \u201cy\u201d");
    expect(html(`&#233; &#xE9; &#XE9; &#x1F48E; &#0; &#xD800; &#x110000; &#${"9".repeat(20)}; &#150; &#x80; &#x81;`)).toBe("\u00e9 \u00e9 \u00e9 \ud83d\udc8e \ufffd \ufffd \ufffd \ufffd \u2013 \u20ac \u0081");
    expect(html("&amp;lt; &amp;amp;")).toBe("&lt; &amp;");
    expect(html("&bogus; &; &# &#x; & alone &eacute &amp &lt3 &nbsp;x")).toBe("&bogus; &; &# &#x; & alone &eacute & <3 \u00a0x");
    expect(html("AT&T")).toBe("AT&T");
    expect(Object.keys(NAMED)).toHaveLength(5 + 96 + 45);
    expect(NAMED.nbsp).toBe("\u00a0");
    expect(NAMED.yuml).toBe("\u00ff");
    expect(NAMED.Agrave).toBe("\u00c0");
    expect(characterReference("&amp;", 0)).toEqual({ text: "&", end: 5 });
    expect(characterReference("&#65x", 0)).toEqual({ text: "A", end: 4 });
    expect(characterReference(`&${"a".repeat(40)};`, 0)).toBeUndefined();
  });

  it("drops script, style and the other raw text elements up to their own closing tag, whatever is in them", () => {
    expect(html("<script>if (a</b) x = '</scripts>';</script>shown")).toBe("shown");
    expect(html("<SCRIPT type='text/javascript'>hidden</SCRIPT >ok")).toBe("ok");
    expect(html("<style>p::after { content: '<p>hidden</p>' }</style>ok")).toBe("ok");
    for (const tag of ["title", "xmp", "iframe", "noembed", "noframes"]) expect(html(`a<${tag}>hidden <b>x</b></${tag}>b`), tag).toBe("ab");
    expect(html("<script/>hidden</script>ok")).toBe("ok");
  });

  it("drops template, noscript, svg, math and object with everything in them, counting the same element nested", () => {
    expect(html("<template><template>a</template>b</template>c")).toBe("c");
    expect(html("<noscript><p>Enable scripts</p></noscript>ok")).toBe("ok");
    expect(html("<svg><title>s</title><text>t</text><svg/></svg>after")).toBe("after");
    expect(html("<math><mi>x</mi></math>after")).toBe("after");
    expect(html("<object><object>a</object>b</object>c")).toBe("c");
    // Only the same element counts: another dropped element's tags inside don't move the count.
    expect(html("<svg><svg></svg>hidden</svg>shown")).toBe("shown");
    expect(html("<svg><math></svg>outside the svg</math>shown")).toBe("outside the svgshown");
    expect(html("<noscript><div>x</div></noscript><div>y</div>")).toBe("y");
  });

  it("drops the head until it ends: at </head>, <body>, a tag that can't be in a head, or text", () => {
    expect(html("<html><head><meta charset=utf-8><title>T</title><link rel=x></head><body>Body</body></html>")).toBe("Body");
    expect(html("<head><title>T</title><body>Body")).toBe("Body");
    expect(html("<head><title>T</title><p>Para")).toBe("Para");
    expect(html("<head><meta name=x> Text <p>more")).toBe("Text\nmore");
    // The tag that ends the head counts: a <pre> keeps its line breaks.
    expect(html("<head><pre>a\nb</pre>")).toBe("a\nb");
    expect(html("<head>\n  <meta charset=utf-8>\n</head>Body")).toBe("Body");
    expect(html("<head><base href=x><basefont><bgsound><noscript>n</noscript><template>t</template><style>s</style><script>j</script></head>ok")).toBe("ok");
  });

  it("reads markup that isn't a tag as text, and passes over declarations, processing instructions and bogus end tags", () => {
    expect(html("a < b and c > d, 1<2")).toBe("a < b and c > d, 1<2");
    expect(html("<!DOCTYPE html><?xml version='1.0'?><![CDATA[x]]>a</>b</3 x>c")).toBe("abc");
    expect(html("<!-- one --><p>a</p><!-- two -- still --><p>b</p>")).toBe("a\nb");
    expect(html("<a title=\"a>b\" data-x='c>d'>text</a><p class=x\"y>z</p>")).toBe("text\nz");
  });

  it("runs an unterminated comment, tag, raw text element or dropped element to the end of the file", () => {
    expect(html("<p>before</p><!-- open")).toBe("before");
    expect(html("<p>before</p><div class='x")).toBe("before");
    expect(html("<p>before</p><div")).toBe("before");
    expect(html("<p>before</p></div")).toBe("before");
    expect(html("<p>before</p><!DOCTYPE")).toBe("before");
    expect(html("<p>before</p><script>x")).toBe("before");
    expect(html("<p>before</p><textarea>x")).toBe("before");
    expect(html("<p>before</p><template>x<p>y</p>")).toBe("before");
    expect(html("<p>before</p><head>x")).toBe("before\nx");
  });

  it("reads hostile pages in linear time: deep nesting, reference floods, unterminated quotes, many partial tags", () => {
    const cases: [string, string, number][] = [
      ["<div>".repeat(300_000) + "deep", "deep", 100],
      ["<template>".repeat(200_000) + "x" + "</template>".repeat(200_000) + "after", "after", 100],
      ["&amp;".repeat(1_000_000), "&".repeat(101), 100],
      ["&#" + "9".repeat(1_000_000) + ";", "\ufffd", 100],
      ["&" + "a".repeat(1_000_000), "&" + "a".repeat(1_000_000), 2_000_000],
      ["<a title='" + "x".repeat(1_000_000), "", 100],
      ["<a ".repeat(300_000) + ">x", "x", 100],
      ["<script>" + "</scrip".repeat(200_000), "", 100],
      ["<!--" + "--".repeat(500_000), "", 100],
      ["a < ".repeat(300_000), "a < a < a < a < a < a < a < a < a < a < a < a < a", 200],
    ];
    for (const [page, expected, max] of cases) {
      const [text, ms] = timed(() => html(page, max));
      if (max === 200) expect(text.startsWith(expected), page.slice(0, 20)).toBe(true);
      else expect(text, page.slice(0, 20)).toBe(expected);
      expect(ms, page.slice(0, 20)).toBeLessThan(2000);
    }
  });

  it("stops reading once the text passes the character limit", () => {
    const page = Array.from({ length: 1000 }, (_, i) => `<p>Paragraph ${i}</p>`).join("");
    const text = html(page, 40);
    expect(text.startsWith("Paragraph 0\nParagraph 1\nParagraph 2")).toBe(true);
    expect(text.length).toBeLessThan(60);
  });

  it("decodes by byte-order mark, then a charset in the first 1,024 bytes, then as UTF-8", () => {
    expect(htmlText(syntheticHtml("<p>Caf\u00e9</p>", { charset: "windows-1252" }), 1000)).toBe("Caf\u00e9");
    expect(htmlString(latin1(`<meta charset="iso-8859-1"><p>caf\u00e9`))).toContain("caf\u00e9");
    expect(htmlString(latin1(`<meta http-equiv="Content-Type" content="text/html; charset='windows-1251'">\u00cf`))).toContain("\u041f");
    const le = new Uint8Array([0xff, 0xfe, ...Array.from("<p>\u00e9</p>").flatMap((c) => [c.charCodeAt(0), 0])]);
    expect(htmlText(le, 100)).toBe("\u00e9");
    const be = new Uint8Array([0xfe, 0xff, ...Array.from("<p>\u00e9</p>").flatMap((c) => [0, c.charCodeAt(0)])]);
    expect(htmlText(be, 100)).toBe("\u00e9");
    expect(htmlString(enc("\ufeff<meta charset=windows-1251><p>\u00e9"))).toBe("<meta charset=windows-1251><p>\u00e9");
    // A UTF-16 or unknown charset in the page is read as UTF-8, as is one past the first 1,024 bytes.
    expect(htmlString(enc("<meta charset=utf-16><p>\u00e9"))).toContain("\u00e9");
    expect(htmlString(enc("<meta charset=no-such-thing><p>\u00e9"))).toContain("\u00e9");
    expect(htmlString(enc(`${" ".repeat(1024)}<meta charset=windows-1251><p>\u00e9`))).toContain("\u00e9");
    expect(htmlString(enc(`<meta charset=${"x".repeat(60)}><p>\u00e9`))).toContain("\u00e9");
  });
});

describe("fileContentText for RTF and HTML", () => {
  it("reads RTF and HTML, cut at the character limit", async () => {
    expect(await fileContentText("rtf", syntheticRtf(["one", "two", "three"]), 9)).toEqual({ text: "one\ntwo", truncated: true });
    expect(await fileContentText("html", enc("<p>one</p><p>two</p><p>three</p>"), 9)).toEqual({ text: "one\ntwo", truncated: true });
    expect(await fileContentText("html", enc("<p>Short</p>"), 9)).toEqual({ text: "Short", truncated: false });
  });

  it("gives no text for an .rtf or .html whose bytes are something else, so it is indexed by its name only", async () => {
    const pdf = syntheticPdf([statementPage([[[72, "Secret terms"]]])]);
    const none = { text: "", truncated: false };
    for (const bytes of [pdf, syntheticDocx(["Secret terms"]), enc("<p>Secret terms</p>"), enc("Plain {secret} terms"), Uint8Array.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])]) {
      expect(await fileContentText("rtf", bytes, 1000)).toEqual(none);
    }
    for (const bytes of [pdf, syntheticDocx(["Secret terms"]), syntheticRtf(["Secret terms"]), Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]), enc("<p>Secret\u0000terms</p>")]) {
      expect(await fileContentText("html", bytes, 1000)).toEqual(none);
    }
  });
});

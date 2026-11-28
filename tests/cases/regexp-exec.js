import { print } from "jsos:intrinsics";

// RegExp matching and the String methods that take RegExps. The output is
// node's (see regexp-objects.js for the objects themselves).
// Like JSON.stringify, which the runtime doesn't have yet.
const quote = (s) => '"' + s.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", "\\n").replaceAll("\b", "\\b") + '"';
const fmt = (v) =>
  v === null
    ? "null"
    : Array.isArray(v)
      ? "[" + v.map(fmt).join(",") + "]"
      : typeof v === "object"
        ? "{" + Object.keys(v).map((k) => quote(k) + ":" + fmt(v[k])).join(",") + "}"
        : typeof v === "string"
          ? quote(v)
          : String(v);
const show = (...values) => print(values.map((v) => (typeof v === "string" ? v : fmt(v))).join(" "));
const m = (re, s) => {
  const r = re.exec(s);
  return r === null ? null : [...r].map((x) => (x === undefined ? "<u>" : x)).concat([r.index]);
};
const report = (f) => {
  try {
    f();
    print("no error");
  } catch (e) {
    print(e.name + ": " + e.message);
  }
};

// Characters, classes, escapes.
show(m(/abc/, "xxabcxx"), m(/a.c/, "a\nc abc"), m(/a.c/s, "a\nc"));
show(m(/[a-c]+/, "zzbcaz"), m(/[^a-c]+/, "abxyc"), m(/\d+\.\d*/, "pi 3.14!"));
show(m(/\w+\s\W/, "hi there!"), m(/[\d\s]+/, "a 1 2 3b"), m(/\x41B\103/, "ABC"));
show(m(/[\b]/, "a\bb"), m(/\cJ/, "a\nb"), m(/\//, "a/b"), m(/[-a]+/, "--a-b"), m(/[a-]+/, "-a-b"));
show(m(/\u{1F600}/u, "x\u{1F600}"), m(/^.$/u, "\u{1F600}"), m(/^.$/, "\u{1F600}"), m(/[\u{1F600}-\u{1F64F}]/u, "a\u{1F610}"));

// Anchors and boundaries.
show(m(/^b/, "ab"), m(/^b/m, "a\nb"), m(/a$/, "a\nb"), m(/a$/m, "a\nb"), m(/\bfoo\b/, "a foo b"), m(/\Boo\B/, "foo"), m(/\Boo/, "foo"));

// Quantifiers: greedy, lazy, counted, nested, empty iterations.
show(m(/a*/, "aaab"), m(/a*?/, "aaab"), m(/a+?b/, "aaab"), m(/a{2}/, "aaa"), m(/a{2,}/, "aaaa"), m(/a{1,2}?/, "aaa"));
show(m(/(ab)+/, "ababab"), m(/(ab)+?/, "ababab"), m(/(?:a|b)*c/, "abbac"), m(/(a*)*/, "b"), m(/(a*)+/, "b"), m(/(a|ab)(c|bcd)(d*)/, "abcd"));
show(m(/(z)((a+)?(b+)?(c))*/, "zaacbbbcac"), m(/(.*?)a(?!(a+)b\2c)\2(.*)/, "baaabaac"), m(/x{1,3}y/, "xxxxy"));
show(m(/a{,2}/, "a{,2}"), m(/{/, "{"), m(/a{2/, "a{2"), m(/]/, "]"));

// Alternation and groups.
show(m(/cat|dog|bird/, "hotdog"), m(/a(b|c)d/, "acd"), m(/(?:x)(y)/, "xy"), m(/(a)|(b)/, "b"));
show(m(/(?<year>\d{4})-(?<month>\d\d)/, "on 2024-05").slice(0, 3), /(?<year>\d{4})-(?<month>\d\d)/.exec("2024-05").groups);

// Backreferences.
show(m(/(a+)b\1/, "aabaa"), m(/(?<q>['"]).*?\k<q>/, `say "hi" 'x'`), m(/\1(a)/, "aa"), m(/(a)|\1b/, "b"), m(/(a)\8/, "a8"));

// Lookaround.
show(m(/foo(?=bar)/, "foobaz foobar"), m(/foo(?!bar)/, "foobar foobaz"), m(/(?<=\$)\d+/, "cost $42"), m(/(?<!\$)\b\d+/, "$4 7"));
show(m(/(?=(a+))a*b\1/, "baaabac"), m(/(?<=(\d+)(\d+))$/, "1053"), m(/(?<=\1(a))b/, "aab"), m(/(?=(a))?/, "a"));

// Case-insensitive.
show(m(/HELLO/i, "say hello"), m(/[a-z]+/i, "ABCdef1"), m(/[^a-z]/i, "abcD1"), m(/(a)\1/i, "aA"), m(/é/i, "É"), m(/σ/i, "Σ"));

// Flags: global, sticky, lastIndex, hasIndices.
const g = /o/g;
show(g.test("foo"), g.lastIndex, g.test("foo"), g.lastIndex, g.test("foo"), g.lastIndex);
const y = /a/y;
show(y.test("ba"), y.lastIndex, (y.lastIndex = 1, y.test("ba")), y.lastIndex);
const d = /(?<x>b)(c)?/d.exec("abc");
show(d.indices, d.indices.groups);
const nonGlobal = /a/;
nonGlobal.lastIndex = 5;
show(nonGlobal.test("a"), nonGlobal.lastIndex);
const r = /a/.exec("xa");
show(Object.keys(r), r.input, r.groups);

// String.prototype.match / matchAll / search.
show("a1b22c333".match(/\d+/g), "abc".match(/x/g), "abc".match(/b/), "abc".match("c"), "a.c".match("."));
show([..."a1b22".matchAll(/\d+/g)].map((x) => x[0] + "@" + x.index), [..."aXbX".matchAll("X")].length);
show("hello".search(/l+/), "hello".search("z"), "a.b".search("."));

// replace / replaceAll.
show("a-b-c".replace("-", "+"), "a-b-c".replaceAll("-", "+"), "aaa".replaceAll("", "_"), "x".replace("x", "$&$&$$"));
show("John Smith".replace(/(\w+)\s(\w+)/, "$2, $1"), "abc".replace(/b/, "[$`|$&|$']"), "abc".replace(/(?<l>b)/, "<$<l>>"));
show("aaa".replace(/a/g, "b"), "abc".replace(/x*/g, "-"), "a1b2".replace(/\d/g, (d, i) => "(" + d * 2 + "@" + i + ")"));
show("backgroundColor".replace(/([A-Z])/g, "-$1").toLowerCase(), "msTransform".replace(/^ms-/, "-ms-"), "$1".replace(/1/, "$0$2$10"));
show("2024-05-06".replace(/(?<y>\d+)-(?<m>\d+)-(?<d>\d+)/, (...args) => fmt(args[args.length - 1])));
show("a<b>&\"c\"".replace(/[<>&"]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" })[c]));

// split.
show("a, b,c".split(/\s*,\s*/), "abc".split(/(b)/), "abc".split(/x*/), "".split(/x/), "".split(/(?:)/), "a1b2c3".split(/\d/, 2));
show("one  two".split(/(\s)+/), "test".split(""), "a,b".split(","), "\u{1F600}x".split(/(?:)/u).length);

// Subclasses and user-defined exec.
class MyRe extends RegExp {
  exec(s) {
    const r = super.exec(s);
    if (r) r[0] = r[0].toUpperCase();
    return r;
  }
}
show(new MyRe("b+", "g")[Symbol.replace]("abbcb", "[$&]"), "xbx".replace(new MyRe("b"), "$&$&"), new MyRe("a") instanceof MyRe);
show("a-b".split(new MyRe("-")), RegExp[Symbol.species] === RegExp);
const fake = { exec: () => ({ 0: "zz", length: 1, index: 1 }), flags: "", [Symbol.replace]: RegExp.prototype[Symbol.replace] };
show(fake[Symbol.replace]("abcd", "Y"), RegExp.prototype.test.call({ exec: () => null }, "x"));

// Long subjects: the backtrack stack is on the heap, not the C stack.
const big = "ab".repeat(50000) + "c";
show(/(?:a|b)*c/.exec(big)[0].length, /(a|b)*c/.exec(big)[1], /.*c/.test(big), big.replace(/b/g, "").length, big.split(/a/).length);

// What react-dom does with RegExps.
const nameStart = ":A-Z_a-z\\u00C0-\\u00D6\\u00D8-\\u00F6\\u00F8-\\u02FF\\u0370-\\u037D\\u037F-\\u1FFF\\u200C-\\u200D\\u2070-\\u218F\\u2C00-\\u2FEF\\u3001-\\uD7FF\\uF900-\\uFDCF\\uFDF0-\\uFFFD";
const validName = new RegExp("^[" + nameStart + "][" + nameStart + "\\-.0-9\\u00B7\\u0300-\\u036F\\u203F-\\u2040]*$");
show(validName.test("data-foo"), validName.test("1bad"), validName.test("aria-label"));
show("WebkitTransition".replace(/([A-Z])/g, "-$1").toLowerCase().replace(/^ms-/, "-ms-"));

// Errors.
report(() => new RegExp("("));
report(() => new RegExp("a)"));
report(() => new RegExp("[b-a]"));
report(() => new RegExp("*"));
report(() => new RegExp("a{2,1}"));
report(() => new RegExp("\\k<x>(?<y>.)", "u"));
report(() => new RegExp("(?<a>.)(?<a>.)"));
report(() => new RegExp("a**"));
report(() => new RegExp("[", "g"));
report(() => new RegExp("\\"));
report(() => new RegExp("(?"));
report(() => new RegExp("x{1}{2}"));
report(() => new RegExp("\\u{110000}", "u"));
report(() => new RegExp("a", "uv"));
report(() => "a".matchAll(/a/));
report(() => "a".replaceAll(/a/, ""));
report(() => "a".includes(/a/));
report(() => "a".startsWith(/a/));
report(() => RegExp.prototype.exec.call({}, ""));

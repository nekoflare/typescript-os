import { print } from "jsos:intrinsics";

// The constants of Number (none can be changed), and isSafeInteger.
for (const k of ["EPSILON", "MAX_SAFE_INTEGER", "MAX_VALUE", "MIN_SAFE_INTEGER", "MIN_VALUE", "NaN", "NEGATIVE_INFINITY", "POSITIVE_INFINITY"]) print(k + " " + Number[k]);
print(Number.MAX_VALUE * 2 === Infinity);
print(Number.MIN_VALUE / 2 === 0);
print(1 + Number.EPSILON > 1 && 1 + Number.EPSILON / 2 === 1);
let threw = false;
try {
  Number.MAX_VALUE = 1;
} catch (e) {
  threw = e instanceof TypeError;
}
print(threw);
print(Object.keys(Number).length);
for (const v of [0, -0, 1.5, 2 ** 53, 2 ** 53 - 1, -(2 ** 53 - 1), -(2 ** 53), NaN, Infinity, "1", null]) print(Number.isSafeInteger(v));

// A class with many methods: each is found, through a cache or not.
class Many {
  m0() {
    return 0 + this.x;
  }
  m1() {
    return 1 + this.x;
  }
  m2() {
    return 2 + this.x;
  }
  m3() {
    return 3 + this.x;
  }
  m4() {
    return 4 + this.x;
  }
  m5() {
    return 5 + this.x;
  }
  m6() {
    return 6 + this.x;
  }
  m7() {
    return 7 + this.x;
  }
  m8() {
    return 8 + this.x;
  }
  m9() {
    return 9 + this.x;
  }
  m10() {
    return 10 + this.x;
  }
  m11() {
    return 11 + this.x;
  }
  m12() {
    return 12 + this.x;
  }
  m13() {
    return 13 + this.x;
  }
  m14() {
    return 14 + this.x;
  }
  m15() {
    return 15 + this.x;
  }
  m16() {
    return 16 + this.x;
  }
  m17() {
    return 17 + this.x;
  }
  m18() {
    return 18 + this.x;
  }
  m19() {
    return 19 + this.x;
  }
  m20() {
    return 20 + this.x;
  }
  m21() {
    return 21 + this.x;
  }
  m22() {
    return 22 + this.x;
  }
  m23() {
    return 23 + this.x;
  }
  m24() {
    return 24 + this.x;
  }
  m25() {
    return 25 + this.x;
  }
  m26() {
    return 26 + this.x;
  }
  m27() {
    return 27 + this.x;
  }
  m28() {
    return 28 + this.x;
  }
  m29() {
    return 29 + this.x;
  }
  m30() {
    return 30 + this.x;
  }
  m31() {
    return 31 + this.x;
  }
  m32() {
    return 32 + this.x;
  }
  m33() {
    return 33 + this.x;
  }
  m34() {
    return 34 + this.x;
  }
  m35() {
    return 35 + this.x;
  }
  m36() {
    return 36 + this.x;
  }
  m37() {
    return 37 + this.x;
  }
  m38() {
    return 38 + this.x;
  }
  m39() {
    return 39 + this.x;
  }
  m40() {
    return 40 + this.x;
  }
  m41() {
    return 41 + this.x;
  }
  m42() {
    return 42 + this.x;
  }
  m43() {
    return 43 + this.x;
  }
  m44() {
    return 44 + this.x;
  }
  m45() {
    return 45 + this.x;
  }
  m46() {
    return 46 + this.x;
  }
  m47() {
    return 47 + this.x;
  }
  m48() {
    return 48 + this.x;
  }
  m49() {
    return 49 + this.x;
  }
  m50() {
    return 50 + this.x;
  }
  m51() {
    return 51 + this.x;
  }
  m52() {
    return 52 + this.x;
  }
  m53() {
    return 53 + this.x;
  }
  m54() {
    return 54 + this.x;
  }
  m55() {
    return 55 + this.x;
  }
  m56() {
    return 56 + this.x;
  }
  m57() {
    return 57 + this.x;
  }
  m58() {
    return 58 + this.x;
  }
  m59() {
    return 59 + this.x;
  }
  m60() {
    return 60 + this.x;
  }
  m61() {
    return 61 + this.x;
  }
  m62() {
    return 62 + this.x;
  }
  m63() {
    return 63 + this.x;
  }
  m64() {
    return 64 + this.x;
  }
  m65() {
    return 65 + this.x;
  }
  m66() {
    return 66 + this.x;
  }
  m67() {
    return 67 + this.x;
  }
  m68() {
    return 68 + this.x;
  }
  m69() {
    return 69 + this.x;
  }
  m70() {
    return 70 + this.x;
  }
  m71() {
    return 71 + this.x;
  }
  m72() {
    return 72 + this.x;
  }
  m73() {
    return 73 + this.x;
  }
  m74() {
    return 74 + this.x;
  }
  m75() {
    return 75 + this.x;
  }
  m76() {
    return 76 + this.x;
  }
  m77() {
    return 77 + this.x;
  }
  m78() {
    return 78 + this.x;
  }
  m79() {
    return 79 + this.x;
  }
}
const a = new Many();
a.x = 1;
const b = new Many();
b.y = 0;
b.x = 2;
let sum = 0;
for (let i = 0; i < 3; i++) for (const o of [a, b]) sum += o.m0() + o.m63() + o.m64() + o.m65() + o.m79() + o["m" + (70 + i)]();
print(sum);
Many.prototype.m79 = function () {
  return -1000;
};
print(a.m79() + b.m79());
delete Many.prototype.m64;
print(a.m64 === undefined && a.m65() === 66);

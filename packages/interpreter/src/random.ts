/**
 * The random numbers that cant::Math gives (docs/adr/0047-math.md). Each run of a program, and
 * each test case, has its own generator. One made from a seed gives the same numbers, in the same
 * order, every time; one made without is seeded from the operating system's random numbers.
 *
 * The generator is SplitMix64, which is fast, passes the usual statistical tests and can start
 * from any 64-bit state. It isn't secure, and neither are cant::Math's random numbers.
 */
export class Random {
  private state: bigint;

  /** A generator seeded with `seed`, any NUMBER, or from the operating system without one. */
  constructor(seed?: number) {
    if (seed === undefined) {
      this.state = crypto.getRandomValues(new BigUint64Array(1))[0] ?? 0n;
    } else {
      // The seed's 64 bits, so that every NUMBER is a different seed. `+ 0` makes -0 the same as 0.
      const bits = new DataView(new ArrayBuffer(8));
      bits.setFloat64(0, seed + 0);
      this.state = bits.getBigUint64(0);
    }
  }

  /** The next 64 random bits. */
  bits(): bigint {
    this.state = BigInt.asUintN(64, this.state + 0x9e3779b97f4a7c15n);
    let z = this.state;
    z = BigInt.asUintN(64, (z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n);
    z = BigInt.asUintN(64, (z ^ (z >> 27n)) * 0x94d049bb133111ebn);
    return z ^ (z >> 31n);
  }

  /** A NUMBER from 0 up to, but not including, 1: one of the 2 ** 53 multiples of 2 ** -53 there, each equally likely. */
  fraction(): number {
    return Number(this.bits() >> 11n) / 2 ** 53;
  }

  /** A whole number from 0 up to, but not including, `count`, which is positive, each equally likely. */
  below(count: bigint): bigint {
    // Draw as many bits as `count - 1` has, and draw again when they are `count` or more, so no
    // number is likelier than another. That happens less than half the time.
    const width = (count - 1n).toString(2).length;
    for (;;) {
      let drawn = 0n;
      for (let have = 0; have < width; have += 64) {
        drawn = (drawn << 64n) | this.bits();
      }
      drawn = BigInt.asUintN(width, drawn);
      if (drawn < count) {
        return drawn;
      }
    }
  }
}

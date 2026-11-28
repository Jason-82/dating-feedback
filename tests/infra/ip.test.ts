import { describe, expect, it } from "vitest";
import { networkOf } from "@/server/ip";

describe("networkOf", () => {
  it("keeps an IPv4 address as it is", () => {
    expect(networkOf("203.0.113.9")).toBe("203.0.113.9");
    expect(networkOf(" 203.0.113.9 ")).toBe("203.0.113.9");
    expect(networkOf("10.0.0.1")).toBe("10.0.0.1");
    expect(networkOf("203.0.113.9")).not.toBe(networkOf("203.0.113.10"));
  });

  it("reduces an IPv6 address to its /64, however it is written", () => {
    const network = "2001:db8:85a3:8d3::/64";
    for (const ip of [
      "2001:db8:85a3:8d3:1319:8a2e:370:7348",
      "2001:0DB8:85A3:08D3:1319:8A2E:0370:7348",
      "2001:db8:85a3:8d3::1",
      "2001:db8:85a3:8d3::",
      "2001:db8:85a3:8d3:ffff:ffff:ffff:ffff",
      "2001:db8:85a3:8d3::192.0.2.1",
    ]) {
      expect(networkOf(ip), ip).toBe(network);
    }
    expect(networkOf("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(networkOf("2001:0db8:0000:0000:0000:0000:0000:0001")).toBe("2001:db8:0:0::/64");
    expect(networkOf("::1")).toBe("0:0:0:0::/64");
  });

  it("tells different /64s apart", () => {
    expect(networkOf("2001:db8:85a3:8d3::1")).not.toBe(networkOf("2001:db8:85a3:8d4::1"));
    expect(networkOf("2001:db8:85a3:8d3::1")).not.toBe(networkOf("2001:db9:85a3:8d3::1"));
  });

  it("reads an IPv4-mapped IPv6 address as the IPv4 address", () => {
    expect(networkOf("::ffff:203.0.113.9")).toBe("203.0.113.9");
    expect(networkOf("::FFFF:203.0.113.9")).toBe("203.0.113.9");
    expect(networkOf("::ffff:cb00:7109")).toBe("203.0.113.9");
    expect(networkOf("0:0:0:0:0:ffff:203.0.113.9")).toBe("203.0.113.9");
  });

  it("drops a port and an IPv6 zone, which don't tell clients apart", () => {
    expect(networkOf("203.0.113.9:54321")).toBe("203.0.113.9");
    expect(networkOf("[2001:db8::1]:443")).toBe("2001:db8:0:0::/64");
    expect(networkOf("[2001:db8::1]")).toBe("2001:db8:0:0::/64");
    expect(networkOf("[::ffff:203.0.113.9]:80")).toBe("203.0.113.9");
    expect(networkOf("fe80::1%eth0")).toBe("fe80:0:0:0::/64");
  });

  it("gives no network for anything unusable", () => {
    for (const ip of [
      undefined,
      null,
      "",
      "   ",
      "unknown",
      "not-an-ip",
      "1.2.3",
      "1.2.3.4.5",
      "256.1.1.1",
      "01.2.3.4",
      "203.0.113.9, 198.51.100.4",
      "2001:db8::g",
      "1:2:3:4:5:6:7:8:9",
      "2001:db8::1::2",
      "[2001:db8::1",
      "%eth0",
      // A valid address made longer than 64 characters by its zone.
      `2001:0db8:0000:0000:0000:0000:0000:0001%${"x".repeat(30)}`,
    ]) {
      expect(networkOf(ip), String(ip)).toBeNull();
    }
  });
});

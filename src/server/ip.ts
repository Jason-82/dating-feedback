import { isIPv4, isIPv6 } from "node:net";

/**
 * The client network behind an IP address, for the rate limits and the 24-hour self-answering check,
 * which store only keyed hashes of it (ctx.crypto.keyedHash). What this returns is as identifying as
 * the address: never store or log it as it is.
 *
 * - IPv4: the address itself.
 * - IPv6: its /64 prefix. A subscriber is usually handed a whole /64, so keying on single addresses
 *   would let one client rotate through as many keys as it likes.
 * - IPv4-mapped IPv6 (::ffff:1.2.3.4): the IPv4 address, so one client reads the same whichever way
 *   the listener reports it.
 * - Anything unusable ("unknown", empty, malformed, over 64 characters): null, no network.
 *
 * A port some proxies append (1.2.3.4:5678, [2001:db8::1]:5678) and an IPv6 zone (%eth0) are
 * dropped first: neither tells clients apart.
 */
export function networkOf(ip: string | undefined | null): string | null {
  if (typeof ip !== "string") return null;
  const value = ip.trim().toLowerCase();
  if (value.length === 0 || value.length > MAX_IP_LENGTH) return null;
  const address = withoutZone(withoutPort(value));
  if (isIPv4(address)) return address;
  if (!isIPv6(address)) return null;
  const groups = ipv6Groups(address);
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) return ipv4Of(groups[6]!, groups[7]!);
  return `${groups.slice(0, 4).map((group) => group.toString(16)).join(":")}::/64`;
}

const MAX_IP_LENGTH = 64;

function withoutPort(value: string): string {
  const bracketed = /^\[([^\]]+)\](?::\d{1,5})?$/.exec(value);
  if (bracketed) return bracketed[1]!;
  const ipv4WithPort = /^(\d{1,3}(?:\.\d{1,3}){3}):\d{1,5}$/.exec(value);
  return ipv4WithPort ? ipv4WithPort[1]! : value;
}

function withoutZone(value: string): string {
  const zone = value.indexOf("%");
  return zone === -1 ? value : value.slice(0, zone);
}

/** The eight 16-bit groups of an address net.isIPv6 has accepted. */
function ipv6Groups(address: string): number[] {
  const [head = "", tail] = address.split("::");
  const left = groupsOf(head);
  const right = tail === undefined ? [] : groupsOf(tail);
  const elided = tail === undefined ? 0 : 8 - left.length - right.length;
  return [...left, ...new Array<number>(elided).fill(0), ...right];
}

/** Hex groups; a dotted IPv4 tail (::ffff:1.2.3.4) stands for the last two. */
function groupsOf(part: string): number[] {
  if (part === "") return [];
  return part.split(":").flatMap((group) => {
    if (!group.includes(".")) return [parseInt(group, 16)];
    const [a = 0, b = 0, c = 0, d = 0] = group.split(".").map(Number);
    return [(a << 8) | b, (c << 8) | d];
  });
}

function ipv4Of(high: number, low: number): string {
  return [high >> 8, high & 0xff, low >> 8, low & 0xff].join(".");
}

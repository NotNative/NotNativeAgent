// SPDX-License-Identifier: Apache-2.0
// Why: endpoint trust-zone classification is one self-contained network rule set; keeping it
// out of config.js lets each file stay under the 500-line gate without scattering the rules.
import { isIP } from 'node:net';

export function endpointZone(url) {
  const raw = url.hostname.toLowerCase();
  // Why: URL.hostname keeps the brackets of an IPv6 literal; isIP answers 0 for them,
  // so every bracketed address would be misread as a public DNS name.
  const host = (raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw).replace(/\.$/u, '');
  if (host === 'localhost') return 'loopback';
  const family = isIP(host);
  if (family === 4) return ipv4Zone(host);
  if (family === 6) return ipv6Zone(host);
  // Security: a hostname that starts with private-IP digits is still a public hostname;
  // DNS classification cannot distinguish an internal name from an Internet one.
  // A single-label name or an mDNS name is different: neither can be a public DNS
  // name — single-label names resolve through the operator's own resolver
  // infrastructure (LLMNR, NetBIOS, mDNS, or its suffix search), and `.local` is
  // link-local multicast DNS by protocol. Both stay inside the network the
  // operator's resolver already serves.
  if (host.endsWith('.local') || !host.includes('.')) return 'private_network';
  return 'public_network';
}

function ipv4Zone(host) {
  const [first, second] = host.split('.').map(Number);
  if (first === 127 || first === 0) return 'loopback';
  if (first === 10 || first === 192 && second === 168 || first === 172 && second >= 16 && second <= 31
    // Link-local carries the cloud-metadata endpoint; CGNAT space is carrier-internal.
    || first === 169 && second === 254 || first === 100 && second >= 64 && second <= 127) {
    return 'private_network';
  }
  return 'public_network';
}

function ipv6Zone(host) {
  const groups = expandIPv6(host);
  if (!groups) return 'public_network';
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 1) return 'loopback';
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && g7 === 0) return 'loopback';
  // IPv4-mapped (::ffff:a.b.c.d): classify by the embedded IPv4 address.
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return ipv4Zone(`${g6 >> 8}.${g6 & 0xff}.${g7 >> 8}.${g7 & 0xff}`);
  }
  // fe80::/10 link-local and fc00::/7 unique-local reach private networks.
  if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xfe00) === 0xfc00) return 'private_network';
  return 'public_network';
}

function expandIPv6(host) {
  const halves = host.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] === '' ? [] : halves[0].split(':');
  const right = halves.length === 2 ? (halves[1] === '' ? [] : halves[1].split(':')) : [];
  if (halves.length < 2 && left.length !== 8) return null;
  if (halves.length === 2 && left.length + right.length > 7) return null;
  const middle = halves.length === 2 ? new Array(8 - left.length - right.length).fill(0) : [];
  const groups = [...left, ...middle, ...right];
  if (groups.length !== 8 || groups.some((group) => !/^[0-9a-f]{1,4}$/u.test(group))) return null;
  return groups.map((group) => parseInt(group, 16));
}

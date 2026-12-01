import type { AddressObject } from 'mailparser';

/** One mailbox as structured JSON: what webhook v2 payloads and message
 *  details carry next to the display strings. */
export interface StructuredAddress {
  address: string;
  name: string | null;
}

/** Flatten mailparser address objects (groups included) into
 *  `{address, name}` entries, lower-casing nothing: the caller decides. */
export function addressList(value: AddressObject | AddressObject[] | undefined): StructuredAddress[] {
  if (!value) return [];
  const out: StructuredAddress[] = [];
  const visit = (entries: { address?: string; name?: string; group?: unknown[] }[]) => {
    for (const e of entries) {
      if (Array.isArray(e.group)) visit(e.group as { address?: string; name?: string }[]);
      else if (e.address) out.push({ address: e.address, name: e.name?.trim() || null });
    }
  };
  for (const obj of Array.isArray(value) ? value : [value]) visit(obj.value ?? []);
  return out;
}

/** First mailbox of a parsed header, or null. */
export function firstAddress(value: AddressObject | AddressObject[] | undefined): StructuredAddress | null {
  return addressList(value)[0] ?? null;
}

/**
 * Parse one header-style mailbox string (`"Jan" <jan@acme.nl>`, `jan@acme.nl`,
 * `Jan <jan@acme.nl>`). Used for provider listings, which hand back the From
 * header as text. Returns null when no address is present.
 */
export function parseMailbox(text: string | null | undefined): StructuredAddress | null {
  if (!text) return null;
  const angle = /^(.*)<([^<>\s]+@[^<>\s]+)>\s*$/.exec(text.trim());
  if (angle) {
    const name = angle[1]!.trim().replace(/^"(.*)"$/, '$1').trim();
    return { address: angle[2]!, name: name || null };
  }
  const bare = /([^\s<>"]+@[^\s<>"]+)/.exec(text);
  return bare ? { address: bare[1]!, name: null } : null;
}

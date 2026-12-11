import type { Decision, Item } from './types.ts';

/** XMP ratings Lightroom, Capture One and Bridge read: -1 is Lightroom's reject flag. */
export const ratingFor: Record<Decision, number> = { super: 5, hot: 4, not: -1 };

/** Unrated, for photos that lost their decision since the last export. */
export const clearedRating = 0;

/**
 * Sidecar file name for an item: the RAW's basename (or the JPEG's, without a RAW) plus .xmp,
 * the convention Lightroom and Capture One look for next to a RAW.
 */
export function sidecarName(item: Item): string {
	const file = item.raw ?? item.jpeg ?? item.name;
	const dot = file.lastIndexOf('.');
	return `${dot > 0 ? file.slice(0, dot) : file}.xmp`;
}

/**
 * A whole sidecar holding only a rating: the packet exiftool writes for a new one, so a sidecar
 * that isn't there yet needs no exiftool call.
 */
export function ratingPacket(rating: number): string {
	return [
		"<?xpacket begin='﻿' id='W5M0MpCehiHzreSzNTczkc9d'?>",
		"<x:xmpmeta xmlns:x='adobe:ns:meta/'>",
		"<rdf:RDF xmlns:rdf='http://www.w3.org/1999/02/22-rdf-syntax-ns#'>",
		" <rdf:Description rdf:about=''",
		"  xmlns:xmp='http://ns.adobe.com/xap/1.0/'>",
		`  <xmp:Rating>${rating}</xmp:Rating>`,
		' </rdf:Description>',
		'</rdf:RDF>',
		'</x:xmpmeta>',
		"<?xpacket end='w'?>",
		''
	].join('\n');
}

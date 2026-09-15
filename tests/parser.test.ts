import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";
import { type BencodeValue, decode, encode, extractInfoBytes } from "@/torrent/parser.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

type BencodeDict = { [key: string]: BencodeValue };

function bytes(value: string): Uint8Array {
	return encoder.encode(value);
}

function text(value: Uint8Array): string {
	return decoder.decode(value);
}

function joinBytes(...parts: Uint8Array[]): Uint8Array {
	const result = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
	let offset = 0;
	for (const part of parts) {
		result.set(part, offset);
		offset += part.length;
	}
	return result;
}

function isDict(value: BencodeValue | undefined): value is BencodeDict {
	return (
		typeof value === "object" &&
		value !== null &&
		!Array.isArray(value) &&
		!(value instanceof Uint8Array)
	);
}

describe("bencode parser", () => {
	it("decodes integers and byte strings", () => {
		assert.equal(decode(bytes("i0e")), 0);
		assert.equal(decode(bytes("i42e")), 42);
		assert.equal(decode(bytes("i-42e")), -42);
		assert.deepStrictEqual(decode(bytes("0:")), new Uint8Array());
		assert.deepStrictEqual(decode(bytes("5:hello")), bytes("hello"));
		assert.deepStrictEqual(
			decode(bytes("6:ab:0c\0")),
			Uint8Array.of(0x61, 0x62, 0x3a, 0x30, 0x63, 0x00),
		);
		assert.deepStrictEqual(decode(bytes("2:é")), Uint8Array.of(0xc3, 0xa9));
	});

	it("decodes nested lists and dictionaries", () => {
		assert.deepStrictEqual(decode(bytes("le")), []);
		assert.deepStrictEqual(decode(bytes("de")), {});
		assert.deepStrictEqual(decode(bytes("li1e3:twoe")), [1, bytes("two")]);
		assert.deepStrictEqual(decode(bytes("d1:ali1ei2ee1:bi3ee")), {
			a: [1, 2],
			b: 3,
		});
		assert.deepStrictEqual(decode(bytes("li1eli2e1:xed1:a1:bee")), [
			1,
			[2, bytes("x")],
			{ a: bytes("b") },
		]);
	});

	it("rejects malformed and incomplete bencode", () => {
		const cases = ["", "x", "3", "1x:value", "6:short", "i42", "l1:a", "d1:ai1e", "i42ee"];

		for (const input of cases) {
			assert.throws(() => decode(bytes(input)));
		}
	});

	it("encodes strings, byte strings, integers, and lists", () => {
		assert.deepStrictEqual(encode(0), bytes("i0e"));
		assert.deepStrictEqual(encode(-7), bytes("i-7e"));
		assert.deepStrictEqual(encode(""), bytes("0:"));
		assert.deepStrictEqual(encode("é"), bytes("2:é"));
		assert.deepStrictEqual(encode([1, bytes("raw"), -2]), bytes("li1e3:rawi-2ee"));
		assert.deepStrictEqual(
			encode(Uint8Array.of(0, 0xff, 0x3a, 0x65)),
			Uint8Array.of(0x34, 0x3a, 0x00, 0xff, 0x3a, 0x65),
		);
	});

	it("sorts dictionary keys and skips undefined values", () => {
		const value: BencodeDict = {
			z: 1,
			a: "x",
			list: [bytes("raw"), -2],
			omitted: undefined as unknown as BencodeValue,
		};

		assert.deepStrictEqual(encode(value), bytes("d1:a1:x4:listl3:rawi-2ee1:zi1ee"));
		assert.deepStrictEqual(encode({}), bytes("de"));
	});

	it("rejects values that cannot be represented as bencode", () => {
		assert.throws(() => encode(Number.NaN), /Non-integer numbers/);
		assert.throws(() => encode(Number.POSITIVE_INFINITY), /Non-integer numbers/);
		assert.throws(() => encode(1.5), /Non-integer numbers/);
	});

	it("round-trips nested values through decode and encode", () => {
		const value: BencodeDict = {
			z: 1,
			a: "é",
			list: [Uint8Array.of(0, 0xff), -2],
			nested: { empty: [] },
		};
		const encoded = encode(value);

		assert.deepStrictEqual(encode(decode(encoded)), encoded);
	});

	it("extracts the exact raw info value without requiring it to be first", () => {
		const infoBytes = joinBytes(
			bytes("d"),
			bytes("4:name"),
			bytes("5:a.bin"),
			bytes("6:length"),
			encode(5),
			bytes("6:pieces"),
			bytes("20:0123456789abcdef0123"),
			bytes("12:piece length"),
			encode(4),
			bytes("5:extra"),
			bytes("l"),
			encode(1),
			bytes("3:raw"),
			bytes("d"),
			encode("a"),
			encode(1),
			bytes("e"),
			bytes("e"),
			bytes("e"),
		);
		const torrentBytes = joinBytes(
			bytes("d"),
			encode("age"),
			encode(42),
			encode("list"),
			encode([1, bytes("two")]),
			encode("info"),
			infoBytes,
			bytes("e"),
		);

		assert.ok(isDict(decode(infoBytes)));
		assert.deepStrictEqual(extractInfoBytes(torrentBytes), infoBytes);
	});

	it("rejects non-torrent buffers and dictionaries without info", () => {
		assert.throws(() => extractInfoBytes(bytes("li1ee")), /not a bencode dict/);
		assert.throws(() => extractInfoBytes(bytes("de")), /No 'info' key found/);
	});

	it("decodes and canonically re-encodes the checked-in torrent fixture", async () => {
		const raw = new Uint8Array(await readFile(new URL("../sample.torrent", import.meta.url)));
		const torrent = decode(raw);

		if (!isDict(torrent) || !isDict(torrent.info)) {
			assert.fail("Sample torrent did not decode to a dictionary with an info dictionary");
		}

		assert.ok(torrent.announce instanceof Uint8Array);
		assert.ok(torrent.info.name instanceof Uint8Array);
		assert.ok(torrent.info.pieces instanceof Uint8Array);
		assert.equal(text(torrent.announce), "http://bittorrent-test-tracker.codecrafters.io/announce");
		assert.equal(text(torrent.info.name), "sample.txt");
		assert.equal(torrent.info.length, 92063);
		assert.equal(torrent.info["piece length"], 32768);
		assert.equal(torrent.info.pieces.length, 60);
		const infoBytes = extractInfoBytes(raw);
		assert.deepStrictEqual(decode(infoBytes), torrent.info);
		assert.deepStrictEqual(encode(torrent), raw);
	});
});

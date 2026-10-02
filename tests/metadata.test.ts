import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";
import { TorrentMetadata } from "@/torrent/metadata.ts";
import { type BencodeValue, encode, extractInfoBytes } from "@/torrent/parser.ts";

const encoder = new TextEncoder();

const FIXTURE = new URL("../sample.torrent", import.meta.url);
const HASH_LENGTH = 20;

type BencodeDict = { [key: string]: BencodeValue };

function bytes(value: string): Uint8Array {
	return encoder.encode(value);
}

function makePieces(count: number): Uint8Array {
	const pieces = new Uint8Array(count * HASH_LENGTH);
	for (let index = 0; index < pieces.length; index++) pieces[index] = index % 251;
	return pieces;
}

// fills in a piece length and a matching piece count so the torrent is internally consistent
function infoDict(fields: BencodeDict, pieceLength: number, totalSize: number): BencodeDict {
	return {
		...fields,
		"piece length": pieceLength,
		pieces: makePieces(Math.ceil(totalSize / pieceLength)),
	};
}

// tests feed deliberately hostile values, so the dicts stay loosely typed and the one
// cast to a bencode dict lives here rather than at every call site
function torrentBytes(
	info: Record<string, unknown> | BencodeValue,
	top: Record<string, unknown> = {},
): Uint8Array {
	return encode({ ...top, info } as BencodeDict);
}
describe("torrent metadata", () => {
	it("reads the checked-in torrent fixture", async () => {
		const raw = new Uint8Array(await readFile(FIXTURE));
		const metadata = TorrentMetadata.fromTorrentBytes(raw);

		assert.deepStrictEqual(
			metadata.infoHash,
			new Uint8Array(createHash("sha1").update(extractInfoBytes(raw)).digest()),
		);
		assert.equal(metadata.infoHashHex, "d69f91e6b2ae4c542468d1073a71d4ea13879a7f");
		assert.equal(metadata.name, "sample.txt");
		assert.equal(metadata.totalSize, 92063);
		assert.equal(metadata.pieceLength, 32768);
		assert.equal(metadata.pieceCount, 3);
	});
});
describe("multi-file torrents", () => {
	it("builds cumulative offsets and joins path segments", () => {
		const metadata = TorrentMetadata.fromTorrentBytes(
			torrentBytes(
				infoDict(
					{
						name: "release",
						files: [
							{ length: 60, path: [bytes("a.bin")] },
							{ length: 90, path: [bytes("sub"), bytes("b.bin")] },
						],
					},
					100,
					150,
				),
			),
		);

		assert.equal(metadata.multiFile, true);
		assert.deepStrictEqual(metadata.files, [
			{ path: "a.bin", length: 60, offset: 0, padding: false },
			{ path: "sub/b.bin", length: 90, offset: 60, padding: false },
		]);
		assert.equal(metadata.totalSize, 150);
		assert.equal(metadata.pieceCount, 2);
		assert.equal(metadata.lastPieceLength, 50);
	});

	it("treats a single-file torrent's name as the only file path", async () => {
		const raw = new Uint8Array(await readFile(FIXTURE));
		const metadata = TorrentMetadata.fromTorrentBytes(raw);

		assert.equal(metadata.multiFile, false);
		assert.deepStrictEqual(metadata.files, [{ path: "sample.txt", length: 92063, offset: 0 }]);
	});

	it("flags zero-length padding files only when attr opts in", () => {
		const files = [
			{ length: 40, path: [bytes("a.bin")] },
			{ length: 0, path: [bytes(".pad"), bytes("40")] },
			{ length: 60, path: [bytes("b.bin")] },
		];

		const withAttr = TorrentMetadata.fromTorrentBytes(
			torrentBytes(infoDict({ name: "n", attr: bytes("p"), files }, 100, 100)),
		);
		const withoutAttr = TorrentMetadata.fromTorrentBytes(
			torrentBytes(infoDict({ name: "n", files }, 100, 100)),
		);

		assert.equal(withAttr.files[1]?.padding, true);
		assert.equal(withAttr.files[1]?.offset, 40);
		assert.equal(withAttr.totalSize, 100);
		assert.equal(withoutAttr.files[1]?.padding, false);
	});

	it("does not flag padding-shaped paths that carry data", () => {
		const files = [
			{ length: 60, path: [bytes("data")] },
			{ length: 40, path: [bytes(".pad"), bytes("real")] },
		];
		const metadata = TorrentMetadata.fromTorrentBytes(
			torrentBytes(infoDict({ name: "n", attr: bytes("p"), files }, 100, 100)),
		);

		assert.equal(metadata.files[1]?.padding, false);
		assert.equal(metadata.totalSize, 100);
	});
});
describe("piece to file ranges", () => {
	// 150 bytes of content at 100 bytes per piece: piece 0 straddles file 0 and
	// file 2, and piece 1 is the trailing piece of file 2
	function straddlingMetadata(): TorrentMetadata {
		const files = [
			{ length: 60, path: [bytes("a.bin")] },
			{ length: 0, path: [bytes(".pad"), bytes("60")] },
			{ length: 90, path: [bytes("b.bin")] },
		];
		return TorrentMetadata.fromTorrentBytes(
			torrentBytes(infoDict({ name: "n", attr: bytes("p"), files }, 100, 150)),
		);
	}

	// 250 bytes at 100 per piece: pieces 0 and 1 sit inside the file, piece 2 is short
	function contiguousMetadata(): TorrentMetadata {
		return TorrentMetadata.fromTorrentBytes(
			torrentBytes(infoDict({ name: "single.bin", length: 250 }, 100, 250)),
		);
	}

	it("maps a piece that spans a file boundary, skipping empty files", () => {
		const ranges = straddlingMetadata().pieceToFileRanges(0);

		assert.deepStrictEqual(
			ranges.map((range) => [range.fileIndex, range.file.path, range.begin, range.length]),
			[
				[0, "a.bin", 0, 60],
				[2, "b.bin", 0, 40],
			],
		);
	});

	it("maps a piece that starts inside a file", () => {
		const ranges = straddlingMetadata().pieceToFileRanges(1);

		assert.deepStrictEqual(
			ranges.map((range) => [range.fileIndex, range.file.path, range.begin, range.length]),
			[[2, "b.bin", 40, 50]],
		);
	});

	it("maps pieces that fall entirely within one file", () => {
		const metadata = contiguousMetadata();

		assert.deepStrictEqual(
			metadata.pieceToFileRanges(0).map((range) => [range.fileIndex, range.begin, range.length]),
			[[0, 0, 100]],
		);
		assert.deepStrictEqual(
			metadata.pieceToFileRanges(1).map((range) => [range.fileIndex, range.begin, range.length]),
			[[0, 100, 100]],
		);
	});

	it("uses the shortened length for the final piece", () => {
		const metadata = contiguousMetadata();

		assert.equal(metadata.pieceCount, 3);
		assert.deepStrictEqual(
			metadata.pieceToFileRanges(2).map((range) => [range.fileIndex, range.begin, range.length]),
			[[0, 200, 50]],
		);
	});

	it("covers every piece exactly once across all files", () => {
		for (const metadata of [straddlingMetadata(), contiguousMetadata()]) {
			let covered = 0;

			for (let pieceIndex = 0; pieceIndex < metadata.pieceCount; pieceIndex++) {
				for (const range of metadata.pieceToFileRanges(pieceIndex)) {
					assert.ok(range.length > 0);
					assert.ok(range.begin >= 0);
					assert.ok(range.begin + range.length <= range.file.length);
					covered += range.length;
				}
			}

			assert.equal(covered, metadata.totalSize);
		}
	});

	it("exposes piece size, offset, and hash accessors", async () => {
		const raw = new Uint8Array(await readFile(FIXTURE));
		const metadata = TorrentMetadata.fromTorrentBytes(raw);

		assert.equal(metadata.pieceOffset(2), 65536);
		assert.equal(metadata.pieceSize(0), 32768);
		assert.equal(metadata.pieceSize(1), 32768);
		assert.equal(metadata.pieceSize(2), metadata.lastPieceLength);
		assert.deepStrictEqual(
			metadata.pieceHash(1),
			metadata.pieces.subarray(HASH_LENGTH, HASH_LENGTH * 2),
		);
	});

	it("rejects out-of-range piece indexes", () => {
		const metadata = contiguousMetadata();

		for (const invalid of [-1, 3, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
			assert.throws(() => metadata.pieceToFileRanges(invalid), RangeError);
			assert.throws(() => metadata.pieceSize(invalid), RangeError);
			assert.throws(() => metadata.pieceOffset(invalid), RangeError);
			assert.throws(() => metadata.pieceHash(invalid), RangeError);
		}
	});
});

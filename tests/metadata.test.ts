import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { before, describe, it } from "node:test";
import { TorrentMetadata } from "@/torrent/metadata.ts";
import { type BencodeValue, encode, extractInfoBytes } from "@/torrent/parser.ts";

const encoder = new TextEncoder();

const FIXTURE = new URL("../sample.torrent", import.meta.url);
const HASH_LENGTH = 20;

type BencodeDict = { [key: string]: BencodeValue };

// the fixture is read and parsed once for every test that needs a real torrent
let fixtureBytes: Uint8Array;
let fixture: TorrentMetadata;

before(async () => {
	fixtureBytes = new Uint8Array(await readFile(FIXTURE));
	fixture = TorrentMetadata.fromTorrentBytes(fixtureBytes);
});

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
	it("reads the checked-in torrent fixture", () => {
		assert.deepStrictEqual(
			fixture.infoHash,
			new Uint8Array(createHash("sha1").update(extractInfoBytes(fixtureBytes)).digest()),
		);
		assert.equal(fixture.infoHashHex, "d69f91e6b2ae4c542468d1073a71d4ea13879a7f");
		assert.equal(fixture.name, "sample.txt");
		assert.equal(fixture.totalSize, 92063);
		assert.equal(fixture.pieceLength, 32768);
		assert.equal(fixture.pieceCount, 3);
		assert.equal(fixture.pieces.length, fixture.pieceCount);
		assert.ok(fixture.pieces.every((hash) => hash.length === HASH_LENGTH));
		assert.equal(fixture.lastPieceLength, 26527);
		assert.equal(fixture.multiFile, false);
		assert.deepStrictEqual(fixture.files, [{ path: "sample.txt", length: 92063, offset: 0 }]);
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

	it("flags zero-length padding files only when attr opts in", () => {
		const files = [
			{ length: 40, path: [bytes("a.bin")] },
			{ length: 0, path: [bytes(".pad"), bytes("40")] },
			{ length: 0, path: [bytes("padding.bin")] },
			{ length: 0, path: [bytes("_____padding_file_1")] },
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
		assert.equal(withAttr.files[2]?.padding, false);
		assert.equal(withAttr.files[3]?.padding, true);
		assert.equal(withAttr.totalSize, 100);
		assert.equal(withoutAttr.files[1]?.padding, false);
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
		const ranges = contiguousMetadata().pieceToFileRanges(2);

		assert.deepStrictEqual(
			ranges.map((range) => [range.fileIndex, range.begin, range.length]),
			[[0, 200, 50]],
		);
	});

	it("tiles every piece across the files with no gaps or overlaps", () => {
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

	it("exposes piece size, offset, and hash accessors", () => {
		assert.equal(fixture.pieceOffset(2), 65536);
		assert.equal(fixture.pieceSize(0), 32768);
		assert.equal(fixture.pieceSize(2), fixture.lastPieceLength);
		assert.equal(
			Buffer.from(fixture.pieceHash(0)).toString("hex"),
			"e876f67a2a8886e8f36b136726c30fa29703022d",
		);
		assert.equal(
			Buffer.from(fixture.pieceHash(2)).toString("hex"),
			"f00d937a0213df1982bc8d097227ad9e909acc17",
		);
	});

	it("rejects out-of-range piece indexes", () => {
		for (const invalid of [-1, 3, 1.5, Number.NaN]) {
			assert.throws(() => fixture.pieceToFileRanges(invalid), RangeError);
			assert.throws(() => fixture.pieceSize(invalid), RangeError);
		}
	});
});

describe("announce parsing", () => {
	function metadataWith(top: BencodeDict): TorrentMetadata {
		return TorrentMetadata.fromTorrentBytes(
			torrentBytes(infoDict({ name: "x.bin", length: 10 }, 10, 10), top),
		);
	}

	it("falls back to announce when announce-list yields no url", () => {
		assert.deepStrictEqual(fixture.announceList, [
			["http://bittorrent-test-tracker.codecrafters.io/announce"],
		]);
		assert.deepStrictEqual(
			metadataWith({ announce: bytes("http://fallback/announce"), "announce-list": [] })
				.announceList,
			[["http://fallback/announce"]],
		);
	});

	it("keeps announce-list tiers intact and prefers them over announce", () => {
		const metadata = metadataWith({
			announce: bytes("http://single/announce"),
			"announce-list": [[bytes("http://a/1"), bytes("http://a/2")], [bytes("http://b/1")]],
		});

		assert.deepStrictEqual(metadata.announceList, [["http://a/1", "http://a/2"], ["http://b/1"]]);
	});

	it("flattens tiers into deduplicated announce urls", () => {
		const metadata = metadataWith({
			"announce-list": [[bytes("http://a/1")], [bytes("http://a/1"), bytes("http://b/1")]],
		});

		assert.deepStrictEqual(metadata.announceUrls, ["http://a/1", "http://b/1"]);
	});

	it("skips malformed tiers, non-byte entries, and blank urls", () => {
		const metadata = metadataWith({
			"announce-list": [
				bytes("http://not-a-tier"),
				[],
				[1, bytes("")],
				[bytes("http://a/1"), bytes("http://a/1")],
			],
		});

		assert.deepStrictEqual(metadata.announceList, [["http://a/1"]]);
	});
});

describe("summary formatting", () => {
	it("scales sizes through binary units", () => {
		assert.equal(fixture.formatSize(0), "0 B");
		assert.equal(fixture.formatSize(999), "999 B");
		assert.equal(fixture.formatSize(1024), "1 KB");
		assert.equal(fixture.formatSize(1536), "1.5 KB");
		assert.equal(fixture.formatSize(1024 ** 6), "1024 PB");
	});

	it("renders the torrent identity and shape", () => {
		const summary = fixture.summary();

		assert.match(summary, /sample\.txt/);
		assert.match(summary, /d69f91e6b2ae4c542468d1073a71d4ea13879a7f/);
		assert.match(summary, /3 x 32 KB/);
	});

	it("reports the private flag from info.private", () => {
		const privateTorrent = TorrentMetadata.fromTorrentBytes(
			torrentBytes(infoDict({ name: "x.bin", length: 10, private: 1 }, 10, 10)),
		);
		const publicTorrent = TorrentMetadata.fromTorrentBytes(
			torrentBytes(infoDict({ name: "x.bin", length: 10, private: 0 }, 10, 10)),
		);

		assert.equal(privateTorrent.isPrivate, true);
		assert.equal(publicTorrent.isPrivate, false);
	});
});

describe("validation", () => {
	it("rejects a torrent without an info dictionary", () => {
		assert.throws(
			() => TorrentMetadata.fromTorrentBytes(torrentBytes(42, { announce: bytes("http://a") })),
			/info dictionary must be a dictionary/,
		);
	});

	it("rejects a missing, empty, or non-byte name", () => {
		for (const name of [bytes(""), 42] as BencodeValue[]) {
			assert.throws(
				() => TorrentMetadata.fromTorrentBytes(torrentBytes({ name, length: 10 })),
				/info\.name/,
			);
		}
	});

	it("rejects a non-integer or non-positive piece length", () => {
		for (const pieceLength of [0, bytes("32768")]) {
			assert.throws(
				() =>
					TorrentMetadata.fromTorrentBytes(
						torrentBytes({
							name: "x",
							length: 10,
							"piece length": pieceLength,
							pieces: makePieces(1),
						}),
					),
				/info\.piece length/,
			);
		}
	});

	it("rejects a non-byte pieces field", () => {
		assert.throws(
			() =>
				TorrentMetadata.fromTorrentBytes(
					torrentBytes({ name: "x", length: 10, "piece length": 10, pieces: 42 }),
				),
			/info\.pieces must be a byte string/,
		);
	});

	it("rejects a pieces field that is not a non-zero multiple of 20 bytes", () => {
		for (const pieces of [new Uint8Array(0), new Uint8Array(21)]) {
			assert.throws(
				() =>
					TorrentMetadata.fromTorrentBytes(
						torrentBytes({ name: "x", length: 10, "piece length": 10, pieces }),
					),
				/info\.pieces must be a non-zero multiple of 20 bytes/,
			);
		}
	});

	it("rejects a single-file torrent with no length", () => {
		assert.throws(
			() =>
				TorrentMetadata.fromTorrentBytes(
					torrentBytes({ name: "x", "piece length": 10, pieces: makePieces(1) }),
				),
			/info\.length must be an integer/,
		);
	});

	it("rejects a piece count that disagrees with the total size", () => {
		assert.throws(
			() =>
				TorrentMetadata.fromTorrentBytes(
					torrentBytes({ name: "x", length: 150, "piece length": 100, pieces: makePieces(1) }),
				),
			/declares 1 pieces but 150 bytes/,
		);
		assert.throws(
			() =>
				TorrentMetadata.fromTorrentBytes(
					torrentBytes({ name: "x", length: 10, "piece length": 10, pieces: makePieces(2) }),
				),
			/declares 2 pieces but 10 bytes/,
		);
	});

	it("rejects a torrent with no content", () => {
		assert.throws(
			() =>
				TorrentMetadata.fromTorrentBytes(
					torrentBytes({ name: "x", length: 0, "piece length": 100, pieces: makePieces(1) }),
				),
			/no content/,
		);
	});

	it("rejects a negative single-file length", () => {
		assert.throws(
			() =>
				TorrentMetadata.fromTorrentBytes(
					torrentBytes({ name: "x", length: -5, "piece length": 10, pieces: makePieces(1) }),
				),
			/info\.length must not be negative/,
		);
	});

	it("rejects a negative file length inside a multi-file entry", () => {
		assert.throws(
			() =>
				TorrentMetadata.fromTorrentBytes(
					torrentBytes({
						name: "x",
						"piece length": 10,
						pieces: makePieces(1),
						files: [{ length: -1, path: [bytes("a.bin")] }],
					}),
				),
			/info\.files\[0\]\.length must not be negative/,
		);
	});

	it("rejects an empty path segment list", () => {
		assert.throws(
			() =>
				TorrentMetadata.fromTorrentBytes(
					torrentBytes({
						name: "x",
						"piece length": 10,
						pieces: makePieces(1),
						files: [{ length: 10, path: [] }],
					}),
				),
			/info\.files\[0\]\.path must be a non-empty list of path segments/,
		);
	});

	it("rejects path segments that escape the download directory", () => {
		const unsafe: BencodeValue[] = [
			bytes(""),
			bytes(".."),
			bytes("/etc/passwd"),
			bytes("..\\windows"),
			bytes("a\0b"),
		];

		for (const segment of unsafe) {
			assert.throws(
				() =>
					TorrentMetadata.fromTorrentBytes(
						torrentBytes({
							name: "x",
							"piece length": 10,
							pieces: makePieces(1),
							files: [{ length: 10, path: [segment] }],
						}),
					),
				/info\.files\[0\]\.path contains an (invalid|unsafe) path segment/,
			);
		}
	});
});

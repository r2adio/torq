import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";
import { TorrentMetadata } from "@/torrent/metadata.ts";
import { extractInfoBytes } from "@/torrent/parser.ts";

const FIXTURE = new URL("../sample.torrent", import.meta.url);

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

"""Public framing for VaultDrop's encrypted file format, version 1."""

from struct import Struct

ENVELOPE_VERSION = 1
MAGIC = b"VDP\x01"
HEADER = Struct(">4sQ8s")
CHUNK_BYTES = 5_000_000
GCM_TAG_BYTES = 16
MANIFEST_BYTES = 4096
METADATA_PART_BYTES = HEADER.size + MANIFEST_BYTES + GCM_TAG_BYTES


def chunk_count(file_size: int) -> int:
    return max(1, (file_size + CHUNK_BYTES - 1) // CHUNK_BYTES)


def envelope_size(file_size: int) -> int:
    return METADATA_PART_BYTES + file_size + chunk_count(file_size) * GCM_TAG_BYTES


def part_size(file_size: int, part_index: int) -> int:
    if part_index == 0:
        return METADATA_PART_BYTES
    return min(CHUNK_BYTES, file_size - (part_index - 1) * CHUNK_BYTES) + GCM_TAG_BYTES


def part_key(file_id: str, part_index: int) -> str:
    return f"{file_id}.{part_index}"


def read_file_size(header: bytes) -> int:
    magic, file_size, _iv_prefix = HEADER.unpack_from(header)
    if magic != MAGIC:
        raise ValueError("Unsupported envelope format.")
    return file_size

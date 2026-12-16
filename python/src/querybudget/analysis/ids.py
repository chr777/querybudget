import hashlib


def finding_id(*parts: str) -> str:
    """Stable id for a finding: same problem in the same scope -> same id (identical to Node.js)."""
    return hashlib.sha256("\x00".join(parts).encode("utf-8")).hexdigest()[:12]

"""Branch-owned static payment QR. This is never evidence of settlement."""
from __future__ import annotations

import base64
import binascii
import copy
import io
import re
import time
from uuid import uuid4

from fastapi import HTTPException
from PIL import Image, ImageOps, UnidentifiedImageError

from touchorders_core.api.lifecycle import assert_open
from touchorders_core.api.orders import validate_branch_id

MAX_IMAGE_BYTES = 512_000
MAX_DATA_LENGTH = 683_000


def sanitize_qr_image(source: str) -> str:
    """Decode only bounded rasters, then encode clean pixels without EXIF/metadata."""
    match = re.fullmatch(r"data:image/(png|jpeg);base64,([A-Za-z0-9+/]+={0,2})", source)
    if len(source) > MAX_DATA_LENGTH or not match:
        raise HTTPException(400, "Choose a PNG or JPEG QR image under 500 KB")
    try:
        raw = base64.b64decode(match[2], validate=True)
        if len(raw) > MAX_IMAGE_BYTES:
            raise ValueError("size")
        with Image.open(io.BytesIO(raw), formats=["PNG", "JPEG"]) as image:
            if image.format != {"png": "PNG", "jpeg": "JPEG"}[match[1]]:
                raise ValueError("type")
            if not all(64 <= side <= 2048 for side in image.size) or getattr(image, "n_frames", 1) != 1:
                raise ValueError("dimensions")
            image.load()
            oriented = ImageOps.exif_transpose(image).convert("RGBA")
            clean = Image.new("RGB", oriented.size, "white")
            clean.paste(oriented, mask=oriented.getchannel("A"))
            output = io.BytesIO()
            clean.save(output, format="PNG")
        result = output.getvalue()
        if len(result) > MAX_IMAGE_BYTES:
            raise ValueError("size")
        return "data:image/png;base64," + base64.b64encode(result).decode("ascii")
    except (ValueError, OSError, SyntaxError, binascii.Error, UnidentifiedImageError, Image.DecompressionBombError) as exc:
        raise HTTPException(400, "Use a valid, single PNG/JPEG image, 64–2048 pixels per side and under 500 KB") from exc


class ManualQrService:
    def __init__(self, db):
        self.db = db

    @staticmethod
    def _validate_scope(uid, company, branch):
        # The Admin SDK builds a REST URL from the path. Reject query and escape
        # characters in addition to invalid Firebase key characters.
        if not isinstance(uid, str) or not re.fullmatch(r'[^.#$\[\]/\\?%\s\x00-\x1f\x7f]{1,128}', uid):
            raise HTTPException(403, "Invalid user identifier")
        if not (isinstance(company, str) and company.startswith('company-') and len(company) <= 120
                and isinstance(branch, str) and branch.startswith('branch-') and len(branch) <= 120):
            raise HTTPException(400, "Invalid branch")
        validate_branch_id(company, branch)

    def _read(self, path, *, shallow=False):
        ref = self.db.reference(path)
        return ref.get(shallow=True) if shallow else ref.get()

    @staticmethod
    def _authorize(read, uid, company, path):
        if read(f'{company}/companyProfile/ownerUids/{uid}') is True:
            return
        if read(f'{path}/users/{uid}/role') != 'manager':
            raise HTTPException(403, "Only this business owner or branch manager can manage the manual QR")

    @staticmethod
    def _require_branch(read, path):
        if not isinstance(read(path, shallow=True), dict):
            raise HTTPException(404, "Branch not found")

    def _check_write(self, read, uid, company, branch):
        path = f'{company}/branches/{branch}'
        self._authorize(read, uid, company, path)
        self._require_branch(read, path)
        if read('lifecycleMaintenance/enabled') is True:
            raise HTTPException(403, "Maintenance is in progress")
        if (read(f'deletionTombstones/{company}/{branch}') is not None
                or read(f'deletionTombstones/{company}/_business') is not None):
            raise HTTPException(403, "Branch is being deleted")
        assert_open({'lifecycle': read(f'{company}/lifecycle')})
        assert_open({'lifecycle': read(f'{path}/lifecycle')})
        entitlement = read(f'billingEntitlements/{company}/{branch}') or {}
        if (entitlement.get("subscriptionStatus") not in {"active", "trialing"}
                or entitlement.get("plan") not in {"basic", "starter", "premium"}
                or int(entitlement.get("periodEndAt") or 0) <= int(time.time() * 1000)):
            raise HTTPException(403, "An active branch plan is required to change the manual QR")

    @staticmethod
    def _public(record):
        return {key: record.get(key) for key in ("enabled", "revision", "imageData", "label", "updatedAt") if key in record}

    def get(self, uid, company, branch):
        self._validate_scope(uid, company, branch)
        # Reads remain possible while subscription access is paused.
        path = f'{company}/branches/{branch}'
        self._authorize(self._read, uid, company, path)
        record = self._read(f'{path}/manualPaymentQr')
        self._require_branch(self._read, path)
        # Scoped reads are not one snapshot. Do not return an image on revoked access.
        self._authorize(self._read, uid, company, path)
        return self._public(record or {"enabled": False, "revision": None})

    def save(self, uid, company, branch, expected_revision, image_data=None, label=None):
        self._validate_scope(uid, company, branch)
        # Authorize before spending CPU decoding an untrusted image; recheck at commit.
        self._check_write(self._read, uid, company, branch)
        image = sanitize_qr_image(image_data) if image_data is not None else None
        if image is not None and (not isinstance(label, str) or not label.strip()
                                  or len(label.strip()) > 80 or any(ord(c) < 32 for c in label)):
            raise HTTPException(400, "Enter the recipient or payment label (1–80 characters)")
        record = {"enabled": image is not None, "revision": str(uuid4()), "updatedAt": int(time.time() * 1000)}
        if image is not None:
            record.update(imageData=image, label=label.strip())

        def update(root):
            root = copy.deepcopy(root or {})

            def snapshot(path, *, shallow=False):
                # Already in memory; recheck only against this transaction attempt.
                value = root
                for part in path.split('/'):
                    value = value.get(part) if isinstance(value, dict) else None
                return value

            self._check_write(snapshot, uid, company, branch)
            current = root[company]['branches'][branch]
            if (current.get("manualPaymentQr") or {}).get("revision") != expected_revision:
                raise HTTPException(409, "The QR was changed by another user. Reload before making changes.")
            current["manualPaymentQr"] = record
            now = record["updatedAt"]
            lifecycle = current.get("lifecycle")
            if lifecycle is not None:
                lifecycle.update(lastActivityAt=now, status="active")
                lifecycle.pop("deleteAt", None)
            current.setdefault("menuLogs", {})[record["revision"]] = {
                "timestamp": now, "action": "Manual payment QR updated" if image else "Manual payment QR removed",
                "updatedByUid": uid,
            }
            return root

        self.db.reference("/").transaction(update)
        return self._public(record)

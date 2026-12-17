#!/usr/bin/env python3
"""
Builds and Apple-signs the iOS/iPadOS Share Sheet shortcut `Send-to-Piyosuke.shortcut`.

Flow:
1. Accepts Images, URLs, Safari Web Pages, or Media from the iOS/iPadOS Share Sheet.
2. Extracts images from input.
   - If an image is present:
     a. Converts losslessly to PNG (preserves exact Oekaki hex codes).
     b. Base64-encodes (no line breaks) and counts characters.
     c. If <= 1,500,000 chars (~1.1 MB PNG, covers CS Oekaki & pets):
        URL-encodes and opens `https://bowertree.github.io/piyosuke/#img=<encoded>`
        -> Piyosuke decodes locally from the URL fragment with zero extra taps and zero server.
     d. Otherwise (very large screenshot):
        Copies lossless PNG to clipboard and opens `https://bowertree.github.io/piyosuke/?from=shortcut`
        -> Piyosuke shows a one-tap "Load Shared Image" banner.
   - Otherwise (shared a Chicken Smoothie URL instead of image bytes):
     URL-encodes the input URL and opens `https://bowertree.github.io/piyosuke/#url=<encoded>`.
"""

import os
import plistlib
import subprocess
import sys
import tempfile
from pathlib import Path

BASE_URL = "https://bowertree.github.io/piyosuke/"
MAX_HASH_B64_CHARS = 1_500_000

# Stable deterministic UUIDs so rebuilds stay clean and diffable
UUID_IMGS = "11111111-1111-4111-8111-000000000001"
UUID_IF_IMG = "11111111-1111-4111-8111-000000000002"
UUID_PNG = "11111111-1111-4111-8111-000000000003"
UUID_B64 = "11111111-1111-4111-8111-000000000004"
UUID_LEN = "11111111-1111-4111-8111-000000000005"
UUID_IF_SIZE = "11111111-1111-4111-8111-000000000006"
UUID_ENC_B64 = "11111111-1111-4111-8111-000000000007"
UUID_IMG_URL = "11111111-1111-4111-8111-000000000008"
UUID_CLIP_URL = "11111111-1111-4111-8111-000000000009"
UUID_IF_SIZE_END = "11111111-1111-4111-8111-00000000000A"
UUID_ENC_LINK = "11111111-1111-4111-8111-00000000000B"
UUID_LINK_URL = "11111111-1111-4111-8111-00000000000C"
UUID_IF_IMG_END = "11111111-1111-4111-8111-00000000000D"


def ext_input_attachment():
    return {
        "Value": {"Type": "ExtensionInput"},
        "WFSerializationType": "WFTextTokenAttachment",
    }


def action_output_attachment(output_uuid: str, output_name: str):
    return {
        "Value": {
            "OutputName": output_name,
            "OutputUUID": output_uuid,
            "Type": "ActionOutput",
        },
        "WFSerializationType": "WFTextTokenAttachment",
    }


def token_string(prefix: str, attachment_value: dict, suffix: str = ""):
    return {
        "Value": {
            "string": f"{prefix}\ufffc{suffix}",
            "attachmentsByRange": {
                f"{{{len(prefix)}, 1}}": attachment_value,
            },
        },
        "WFSerializationType": "WFTextTokenString",
    }


def build_shortcut_dict() -> dict:
    actions = [
        # 1. Extract image(s) from Share Sheet input
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.detect.images",
            "WFWorkflowActionParameters": {
                "UUID": UUID_IMGS,
                "WFInput": ext_input_attachment(),
            },
        },
        # 2. If Images has any value (WFCondition 100)
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.conditional",
            "WFWorkflowActionParameters": {
                "GroupingIdentifier": UUID_IF_IMG,
                "WFCondition": 100,
                "WFControlFlowMode": 0,
                "WFInput": {
                    "Type": "Variable",
                    "Variable": action_output_attachment(UUID_IMGS, "Images"),
                },
            },
        },
        # 2a. Convert losslessly to PNG so exact Oekaki RGB values survive
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.image.convert",
            "WFWorkflowActionParameters": {
                "UUID": UUID_PNG,
                "WFImageFormat": "PNG",
                "WFImagePreserveMetadata": False,
                "WFInput": action_output_attachment(UUID_IMGS, "Images"),
            },
        },
        # 2b. Base64 encode without line breaks
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.base64encode",
            "WFWorkflowActionParameters": {
                "UUID": UUID_B64,
                "WFBase64LineBreakMode": "None",
                "WFEncodeMode": "Encode",
                "WFInput": action_output_attachment(UUID_PNG, "Converted Image"),
            },
        },
        # 2c. Count characters to decide instant URL-hash handoff vs clipboard handoff
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.count",
            "WFWorkflowActionParameters": {
                "Input": action_output_attachment(UUID_B64, "Base64 Encoded"),
                "UUID": UUID_LEN,
                "WFCountType": "Characters",
            },
        },
        # 2d. If Count < 1,500,000 (WFCondition 2 = Is Less Than)
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.conditional",
            "WFWorkflowActionParameters": {
                "GroupingIdentifier": UUID_IF_SIZE,
                "WFCondition": 2,
                "WFControlFlowMode": 0,
                "WFInput": {
                    "Type": "Variable",
                    "Variable": action_output_attachment(UUID_LEN, "Count"),
                },
                "WFNumberValue": MAX_HASH_B64_CHARS,
            },
        },
        # Small/normal artwork: URL-encode base64 and open #img=<encoded>
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.urlencode",
            "WFWorkflowActionParameters": {
                "UUID": UUID_ENC_B64,
                "WFEncodeMode": "Encode",
                "WFInput": token_string(
                    "",
                    {
                        "OutputName": "Base64 Encoded",
                        "OutputUUID": UUID_B64,
                        "Type": "ActionOutput",
                    },
                ),
            },
        },
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.url",
            "WFWorkflowActionParameters": {
                "UUID": UUID_IMG_URL,
                "WFURLActionURL": token_string(
                    f"{BASE_URL}#img=",
                    {
                        "OutputName": "URL Encoded Text",
                        "OutputUUID": UUID_ENC_B64,
                        "Type": "ActionOutput",
                    },
                ),
            },
        },
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.openurl",
            "WFWorkflowActionParameters": {
                "WFInput": action_output_attachment(UUID_IMG_URL, "URL"),
            },
        },
        # Otherwise (large screenshot > ~1.1 MB PNG): copy lossless PNG and open ?from=shortcut
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.conditional",
            "WFWorkflowActionParameters": {
                "GroupingIdentifier": UUID_IF_SIZE,
                "WFControlFlowMode": 1,
            },
        },
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.setclipboard",
            "WFWorkflowActionParameters": {
                "WFInput": action_output_attachment(UUID_PNG, "Converted Image"),
            },
        },
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.url",
            "WFWorkflowActionParameters": {
                "UUID": UUID_CLIP_URL,
                "WFURLActionURL": f"{BASE_URL}?from=shortcut",
            },
        },
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.openurl",
            "WFWorkflowActionParameters": {
                "WFInput": action_output_attachment(UUID_CLIP_URL, "URL"),
            },
        },
        # End inner If
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.conditional",
            "WFWorkflowActionParameters": {
                "GroupingIdentifier": UUID_IF_SIZE,
                "UUID": UUID_IF_SIZE_END,
                "WFControlFlowMode": 2,
            },
        },
        # 3. Otherwise (no image in Share Sheet input -> treat as URL)
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.conditional",
            "WFWorkflowActionParameters": {
                "GroupingIdentifier": UUID_IF_IMG,
                "WFControlFlowMode": 1,
            },
        },
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.urlencode",
            "WFWorkflowActionParameters": {
                "UUID": UUID_ENC_LINK,
                "WFEncodeMode": "Encode",
                "WFInput": token_string("", {"Type": "ExtensionInput"}),
            },
        },
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.url",
            "WFWorkflowActionParameters": {
                "UUID": UUID_LINK_URL,
                "WFURLActionURL": token_string(
                    f"{BASE_URL}#url=",
                    {
                        "OutputName": "URL Encoded Text",
                        "OutputUUID": UUID_ENC_LINK,
                        "Type": "ActionOutput",
                    },
                ),
            },
        },
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.openurl",
            "WFWorkflowActionParameters": {
                "WFInput": action_output_attachment(UUID_LINK_URL, "URL"),
            },
        },
        # End outer If
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.conditional",
            "WFWorkflowActionParameters": {
                "GroupingIdentifier": UUID_IF_IMG,
                "UUID": UUID_IF_IMG_END,
                "WFControlFlowMode": 2,
            },
        },
    ]

    return {
        "WFWorkflowMinimumClientVersion": 900,
        "WFWorkflowMinimumClientVersionString": "900",
        "WFWorkflowClientVersion": "2605.0.5",
        "WFWorkflowIcon": {
            # Warm orange matching Piyosuke brand (#D96B27) + eyedropper/palette glyph
            "WFWorkflowIconStartColor": 4274264319,
            "WFWorkflowIconGlyphNumber": 59771,
        },
        "WFWorkflowHasShortcutInputVariables": True,
        "WFWorkflowHasOutputFallback": False,
        "WFWorkflowImportQuestions": [],
        "WFWorkflowTypes": ["ActionExtension"],
        "WFWorkflowInputContentItemClasses": [
            "WFImageContentItem",
            "WFURLContentItem",
            "WFSafariWebPageContentItem",
            "WFPhotoMediaContentItem",
            "WFGenericFileContentItem",
        ],
        "WFWorkflowOutputContentItemClasses": [],
        "WFWorkflowActions": actions,
    }


def main() -> int:
    root = Path(__file__).resolve().parent.parent
    out_path = root / "public" / "Send-to-Piyosuke.shortcut"
    unsigned_path = Path("/tmp/Send-to-Piyosuke-unsigned.shortcut")
    signed_tmp = Path("/tmp/Send-to-Piyosuke-signed.shortcut")

    plist_data = build_shortcut_dict()
    with unsigned_path.open("wb") as f:
        plistlib.dump(plist_data, f, fmt=plistlib.FMT_BINARY)

    try:
        res = subprocess.run(
            [
                "shortcuts",
                "sign",
                "--mode",
                "anyone",
                "--input",
                str(unsigned_path),
                "--output",
                str(signed_tmp),
            ],
            capture_output=True,
            text=True,
        )
        if res.returncode != 0:
            print(f"shortcuts sign failed: {res.stderr}", file=sys.stderr)
            return res.returncode
        out_path.write_bytes(signed_tmp.read_bytes())
        print(f"Signed shortcut written to {out_path} ({out_path.stat().st_size} bytes)")
        return 0
    finally:
        for p in (unsigned_path, signed_tmp):
            if p.exists():
                p.unlink()


if __name__ == "__main__":
    raise SystemExit(main())

#!/usr/bin/env python3
"""Generates the two Automator Quick Actions (Services menu entries) that put the assistant in every app.
    python3 mac/make-quick-actions.py [Name] [output-dir]      (install.sh does this for you)"""
import os
import plistlib
import sys
import uuid

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
NAME = sys.argv[1] if len(sys.argv) > 1 and sys.argv[1].isalpha() else "Kairo"
OUT = sys.argv[2] if len(sys.argv) > 2 else os.path.join(ROOT, "mac")


def run_shell_action(command: str) -> dict:
    u = lambda: str(uuid.uuid4()).upper()
    return {
        "action": {
            "AMAccepts": {"Container": "List", "Optional": True, "Types": ["com.apple.cocoa.string"]},
            "AMActionVersion": "2.0.3",
            "AMApplication": ["Automator"],
            "AMParameterProperties": {"COMMAND_STRING": {}, "CheckedForUserDefaultShell": {}, "inputMethod": {}, "shell": {}, "source": {}},
            "AMProvides": {"Container": "List", "Types": ["com.apple.cocoa.string"]},
            "ActionBundlePath": "/System/Library/Automator/Run Shell Script.action",
            "ActionName": "Run Shell Script",
            "ActionParameters": {
                "COMMAND_STRING": command,
                "CheckedForUserDefaultShell": True,
                "inputMethod": 0,
                "shell": "/bin/bash",
                "source": "",
            },
            "BundleIdentifier": "com.apple.RunShellScript",
            "CFBundleVersion": "2.0.3",
            "CanShowSelectedItemsWhenRun": False,
            "CanShowWhenRun": True,
            "Category": ["AMCategoryUtilities"],
            "Class Name": "RunShellScriptAction",
            "InputUUID": u(),
            "Keywords": ["Shell", "Script", "Command", "Run", "Unix"],
            "OutputUUID": u(),
            "UUID": u(),
            "UnlocalizedApplications": ["Automator"],
            "arguments": {
                "0": {"default value": 0, "name": "inputMethod", "required": "0", "type": 0, "uuid": "0"},
                "1": {"default value": False, "name": "CheckedForUserDefaultShell", "required": "0", "type": 0, "uuid": "1"},
                "2": {"default value": "", "name": "source", "required": "0", "type": 0, "uuid": "2"},
                "3": {"default value": "", "name": "COMMAND_STRING", "required": "0", "type": 0, "uuid": "3"},
                "4": {"default value": "/bin/sh", "name": "shell", "required": "0", "type": 0, "uuid": "4"},
            },
            "isViewVisible": 1,
            "location": "309.000000:253.000000",
            "nibPath": "/System/Library/Automator/Run Shell Script.action/Contents/Resources/Base.lproj/main.nib",
        },
        "isViewVisible": 1,
    }


def workflow(command: str, input_type: str) -> dict:
    return {
        "AMApplicationBuild": "523",
        "AMApplicationVersion": "2.10",
        "AMDocumentVersion": "2",
        "actions": [run_shell_action(command)],
        "connectors": {},
        "workflowMetaData": {
            "applicationBundleIDsByPath": {},
            "applicationPaths": [],
            "inputTypeIdentifier": input_type,
            "outputTypeIdentifier": "com.apple.Automator.nothing",
            "presentationMode": 15,
            "processesInput": 0,
            "serviceInputTypeIdentifier": input_type,
            "serviceOutputTypeIdentifier": "com.apple.Automator.nothing",
            "serviceProcessesInput": 0,
            "systemImageName": "NSActionTemplate",
            "useAutomaticInputType": 0,
            "workflowTypeIdentifier": "com.apple.Automator.servicesMenu",
        },
    }


def info(name: str, with_text: bool) -> dict:
    svc = {
        "NSBackgroundColorName": "background",
        "NSIconName": "NSActionTemplate",
        "NSMenuItem": {"default": name},
        "NSMessage": "runWorkflowAsService",
    }
    if with_text:
        svc["NSSendTypes"] = ["public.utf8-plain-text"]
    return {"NSServices": [svc]}


NOT_RUNNING = f"""osascript -e 'display notification "Start it with: jarvis restart" with title "{NAME} is not running"'"""

ASK = f"""# Ask {NAME} about the selected text: opens the web app with the selection quoted in the composer.
export PATH="/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:$PATH"
PORT="${{JARVIS_PORT:-4141}}"
sel="$(cat)"
if ! curl -s -m 2 -o /dev/null "http://localhost:$PORT/api/status"; then
  {NOT_RUNNING}
  exit 0
fi
enc="$(printf '%s' "$sel" | /usr/bin/python3 -c 'import sys,urllib.parse; print(urllib.parse.quote(sys.stdin.read()[:6000]))')"
open "http://localhost:$PORT/?ctx=$enc"
"""

OPEN = f"""# Open {NAME} from anywhere.
export PATH="/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:$PATH"
PORT="${{JARVIS_PORT:-4141}}"
if ! curl -s -m 2 -o /dev/null "http://localhost:$PORT/api/status"; then
  {NOT_RUNNING}
  exit 0
fi
open "http://localhost:$PORT/"
"""

for name, cmd, itype, with_text in [
    (f"Ask {NAME}", ASK, "com.apple.Automator.text", True),
    (f"Open {NAME}", OPEN, "com.apple.Automator.nothing", False),
]:
    d = os.path.join(OUT, f"{name}.workflow", "Contents")
    os.makedirs(d, exist_ok=True)
    with open(os.path.join(d, "document.wflow"), "wb") as f:
        plistlib.dump(workflow(cmd, itype), f)
    with open(os.path.join(d, "Info.plist"), "wb") as f:
        plistlib.dump(info(name, with_text), f)
    plistlib.load(open(os.path.join(d, "document.wflow"), "rb"))
    plistlib.load(open(os.path.join(d, "Info.plist"), "rb"))
    print("wrote", d)

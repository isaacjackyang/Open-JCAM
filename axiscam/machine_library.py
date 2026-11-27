"""Persist the local workbench's machine profiles across ports and sessions."""

import json
import os
from pathlib import Path
import sqlite3


class RevisionConflict(ValueError):
    """Another workbench has already saved a newer revision."""


def library(update=None):
    home = Path(os.environ.get("OPEN_JCAM_DATA_DIR", Path.home() / ".open-jcam"))
    home.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(home / "machines.sqlite3")
    try:
        with db:
            db.execute(
                "CREATE TABLE IF NOT EXISTS library "
                "(id INTEGER PRIMARY KEY, revision INTEGER NOT NULL, data TEXT NOT NULL)"
            )
            if update is not None:
                db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT revision, data FROM library WHERE id=1").fetchone()
            revision, data = row or (0, '{"profiles": [], "defaultId": null}')
            if update is None:
                return dict(json.loads(data), revision=revision)
            if not isinstance(update, dict) or type(update.get("revision")) is not int:
                raise ValueError("無效的機台庫修訂")
            if update["revision"] != revision:
                raise RevisionConflict("機台庫已被其他工作台更新，請重新載入後再編輯。")
            profiles = update.get("profiles")
            if not isinstance(profiles, list):
                raise ValueError("無效的機台設定檔清單")
            ids = set()
            names = set()
            for profile in profiles:
                if (
                    not isinstance(profile, dict)
                    or profile.get("kind") != "machine_profile"
                    or profile.get("version") != 1
                    or not all(isinstance(profile.get(k), str) and profile[k].strip()
                               for k in ("id", "name", "architecture", "post"))
                    or not isinstance(profile.get("machine"), dict)
                    or not isinstance(profile.get("options"), dict)
                    or not isinstance(profile.get("m_codes"), list)
                ):
                    raise ValueError("無效的機台設定檔")
                if profile["id"] in ids or profile["name"] in names:
                    raise ValueError("機台識別碼及名稱必須唯一")
                ids.add(profile["id"])
                names.add(profile["name"])
            selected = update.get("defaultId")
            if selected is not None and (not isinstance(selected, str) or selected not in ids):
                raise ValueError("無效的預設機台")
            record = dict(profiles=profiles, defaultId=selected)
            db.execute(
                "INSERT OR REPLACE INTO library VALUES (1, ?, ?)",
                (revision + 1, json.dumps(record, allow_nan=False)),
            )
            return dict(record, revision=revision + 1)
    finally:
        db.close()

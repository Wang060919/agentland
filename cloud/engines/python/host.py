"""Runs one model package inside the sandbox (cloud/engines/python.mjs starts it).

The package's entry file provides
    load(model_dir)          -> state      called once, when the deployment starts
    predict(state, input)    -> dict       called for every request; `input` is the buyer's JSON

It talks to the cloud over stdin / stdout, one JSON object per line, and needs no network at all:
    <- {"id": 7, "input": {...}}
    -> {"id": 7, "ok": true, "output": {...}, "ms": 41}
    -> {"id": 7, "ok": false, "error": "ValueError: ..."}
The first line it writes is {"ready": true} (or {"ready": false, "error": ...} when load() fails).
Anything the package prints goes to stderr, so it cannot corrupt the protocol.
"""
import importlib.util
import json
import os
import sys
import time
import traceback


def _plain(value):
    """numpy scalars and arrays, and anything else json cannot write, as plain values."""
    if hasattr(value, "tolist"):
        return value.tolist()
    if hasattr(value, "item"):
        return value.item()
    return str(value)


def main():
    model_dir, entry = sys.argv[1], sys.argv[2]
    channel = sys.stdout
    sys.stdout = sys.stderr

    def send(message):
        channel.write(json.dumps(message, ensure_ascii=False, default=_plain) + "\n")
        channel.flush()

    try:
        sys.path.insert(0, model_dir)
        spec = importlib.util.spec_from_file_location("agentland_model", os.path.join(model_dir, entry))
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        if not hasattr(module, "predict"):
            raise RuntimeError(f"{entry} has no predict(state, input) function")
        state = module.load(model_dir) if hasattr(module, "load") else None
    except Exception as error:  # noqa: BLE001 - report whatever went wrong while loading
        traceback.print_exc()
        send({"ready": False, "error": f"{type(error).__name__}: {error}"[:800]})
        return
    send({"ready": True})

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        started = time.time()
        request_id = None
        try:
            request = json.loads(line)
            request_id = request.get("id")
            output = module.predict(state, request.get("input") or {})
            if not isinstance(output, dict):
                raise TypeError("predict() must return a dict")
            send({"id": request_id, "ok": True, "output": output, "ms": round((time.time() - started) * 1000)})
        except Exception as error:  # noqa: BLE001 - one bad request must not stop the model
            traceback.print_exc()
            send({"id": request_id, "ok": False, "error": f"{type(error).__name__}: {error}"[:800]})


if __name__ == "__main__":
    main()

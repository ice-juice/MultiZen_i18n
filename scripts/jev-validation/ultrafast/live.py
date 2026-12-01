"""Exercise upstream browser.py against a real disposable page through local CDP."""
import argparse
import copy
import json
import os
import socket
import sys
import time
import types
import urllib.request
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument("--source", required=True)
parser.add_argument("--bridge", required=True)
parser.add_argument("--token", required=True)
parser.add_argument("--output", required=True)
parser.add_argument("--python-deps")
args = parser.parse_args()
sys.path.insert(0, str(Path(args.source).resolve()))
if args.python_deps:
    sys.path.insert(0, str(Path(args.python_deps).resolve()))
for name in ("TYPESAFE_API_KEY", "TEXT_MODEL_API_KEY"):
    os.environ.pop(name, None)

real_connect = socket.socket.connect


def local_only(sock, address):
    if address[0] not in ("127.0.0.1", "::1"):
        raise AssertionError("External network is forbidden in the validation")
    return real_connect(sock, address)


socket.socket.connect = local_only
calls = []
fault = None


def request(path, body=None):
    req = urllib.request.Request(args.bridge + path,
        data=json.dumps(body or {}).encode(),
        headers={"Content-Type": "application/json", "Authorization": "Bearer " + args.token})
    with urllib.request.urlopen(req, timeout=10) as response:
        result = json.load(response)
    if "bridge_error" in result:
        raise RuntimeError(result["bridge_error"])
    return result


def cdp(method, session_id=None, **params):
    global fault
    calls.append({"method": method, "mutation": method.startswith("Input.")})
    result = request("/cdp", {"method": method, "params": params})
    if fault == "lose_select_result" and method == "Runtime.evaluate" and "e.value=action.value" in params.get("expression", ""):
        fault = None
        return {"result": {}}
    return result


def no_daemon():
    raise AssertionError("This validation does not attach the upstream global daemon")


harness = types.ModuleType("browser_harness")
admin = types.ModuleType("browser_harness.admin")
helpers = types.ModuleType("browser_harness.helpers")
admin.ensure_daemon = no_daemon
helpers.cdp = cdp
sys.modules.update({"browser_harness": harness, "browser_harness.admin": admin,
                    "browser_harness.helpers": helpers})

from jev_ultrafast import agent as loop
from jev_ultrafast import model
from jev_ultrafast.browser import Browser, StalePage

b = Browser.__new__(Browser)
b.session = "owned-fixture-page"
b.target = None
results = []


def check(name, run):
    t0 = time.perf_counter()
    calls.clear()
    request("/reset")
    b.after_input = None
    try:
        evidence = run()
        results.append({"name": name, "outcome": "passed", "evidence": evidence,
                        "cdp_calls": len(calls), "seconds": time.perf_counter() - t0})
        print("PASS " + name, flush=True)
    except Exception as exc:
        results.append({"name": name, "outcome": "failed", "error": str(exc),
                        "cdp_calls": len(calls), "seconds": time.perf_counter() - t0})
        print("FAIL " + name + ": " + str(exc), flush=True)


def evaluate(js):
    return b.evaluate(js)


def find(snapshot, label, kind="click"):
    return next(a for a in snapshot["actions"] if a["label"] == label and a["kind"] == kind)


def snapshot_contract():
    calls.clear()
    state = b.observe(screenshot=False)
    assert len(calls) == 1 and calls[0]["method"] == "Runtime.evaluate"
    assert "screenshot" not in state
    assert find(state, "用户名", "fill")["value"] == "初始值"
    assert find(state, "查询")["role"] == "button"
    assert find(state, "记住选择")["role"] == "checkbox"
    labels = [a["label"] for a in state["actions"]]
    assert "禁用按钮" not in labels and "隐藏按钮" not in labels
    return {"single_read": True, "labels": labels, "model_images": 0}


def stable_identity():
    first = b.observe(screenshot=False)
    original = find(first, "查询")
    second = b.observe(screenshot=False)
    assert find(second, "查询")["node"] == original["node"]
    evaluate("document.querySelector('#go').replaceWith(document.querySelector('#go').cloneNode(true))")
    new = b.observe(screenshot=False)
    assert find(new, "查询")["node"] != original["node"]
    assert b.fresh(first, original) is False
    before = len([c for c in calls if c["mutation"]])
    try:
        b.act(original, first)
        raise AssertionError("replaced target acted")
    except StalePage:
        pass
    assert len([c for c in calls if c["mutation"]]) == before
    return {"original_node": original["node"], "new_node": find(new, "查询")["node"], "stale_mutations": 0}


def refuses_covered():
    s = b.observe(screenshot=False)
    target = find(s, "查询")
    evaluate("(() => {const b=document.querySelector('#go').getBoundingClientRect();const d=document.createElement('div');d.id='cover';d.style.cssText=`position:fixed;z-index:1000;left:${b.x}px;top:${b.y}px;width:${b.width}px;height:${b.height}px;background:red`;document.body.append(d)})()")
    # Observe again: the snapshot can contain covered controls; the executor must reject them.
    s = b.observe(screenshot=False)
    target = find(s, "查询")
    before = len([c for c in calls if c["mutation"]])
    try:
        b.act(target, s)
        raise AssertionError("covered target acted")
    except StalePage:
        pass
    assert len([c for c in calls if c["mutation"]]) == before
    assert evaluate("window.clicks") == 0
    return {"covered_target_listed": True, "executor_rejected": True, "click_count": 0}


def refuses_disabled():
    s = b.observe(screenshot=False)
    target = find(s, "查询")
    evaluate("document.querySelector('#go').disabled=true")
    before = len([c for c in calls if c["mutation"]])
    try:
        b.act(target, s)
        raise AssertionError("disabled target acted")
    except StalePage:
        pass
    assert len([c for c in calls if c["mutation"]]) == before
    return {"disabled_after_observation_rejected": True}


def real_fill_click_select():
    s = b.observe(screenshot=False)
    b.act(find(s, "用户名", "fill"), s, "中文测试值")
    assert evaluate("document.querySelector('#username').value") == "中文测试值"
    s = b.observe(screenshot=False)
    b.act(find(s, "查询"), s)
    assert evaluate("window.clicks") == 1
    s = b.observe(screenshot=False)
    target = next(a for a in s["actions"] if a["kind"] == "select" and a["value"] == "blue")
    b.act(target, s)
    assert evaluate("document.querySelector('#color').value") == "blue"
    assert evaluate("window.selectChanges") == 1
    return {"text": "中文测试值", "click_count": 1, "select_change_count": 1,
            "insert_text_calls": sum(c["method"] == "Input.insertText" for c in calls)}


def uncovered_mutation_identity():
    s = b.observe(screenshot=False)
    target = find(s, "查询")
    evaluate("document.querySelector('#clock').textContent='unrelated updated clock'")
    assert b.fresh(s, target)
    b.act(target, s)
    assert evaluate("window.clicks") == 1
    return {"unrelated_text_outside_form_does_not_invalidate_click": True}


def unsupported_surfaces():
    s = b.observe(screenshot=False)
    labels = [a["label"] for a in s["actions"]]
    assert "FrameOnly" not in labels and "ShadowOnly" not in labels and "CanvasOnly" not in labels
    return {"iframe_not_traversed": True, "open_shadow_not_traversed": True,
            "canvas_not_interpreted": True, "classification": "confirmed_limit"}


def readonly_after_observation():
    s = b.observe(screenshot=False)
    target = find(s, "用户名", "fill")
    evaluate("document.querySelector('#username').readOnly=true")
    before = len([c for c in calls if c["mutation"]])
    try:
        b.act(target, s, "must-not-write")
        raise AssertionError("readonly target filled")
    except StalePage:
        pass
    assert len([c for c in calls if c["mutation"]]) == before
    assert evaluate("document.querySelector('#username').value") == "初始值"
    return {"readonly_prevents_input": True}


def missing_credentials():
    s = b.observe(screenshot=False)
    before = len([c for c in calls if c["mutation"]])
    try:
        model.choose(s, "Click query", [])
        raise AssertionError("missing Jev key was accepted")
    except KeyError as exc:
        assert "TYPESAFE_API_KEY" in str(exc)
    try:
        model.field_text({"goal": "Fill a name"})
        raise AssertionError("missing text key was accepted")
    except ValueError as exc:
        assert "TEXT_MODEL_API_KEY" in str(exc)
    assert len([c for c in calls if c["mutation"]]) == before
    # Plain browser operation remains possible; the upstream Agent has no automatic routing for it.
    b.act(find(s, "查询"), s)
    return {"missing_jev": "KeyError", "missing_text": "ValueError",
            "low_level_click_without_keys": evaluate("window.clicks") == 1,
            "automatic_normal_fallback": False}


def select_unknown_no_replay():
    global fault
    s = b.observe(screenshot=False)
    target = next(a for a in s["actions"] if a["kind"] == "select" and a["value"] == "blue")
    a = loop.Agent.__new__(loop.Agent)
    a.browser = b
    a.screenshots = False
    a.pending_text = None
    a.state = dict(browser=b, page=s, decision=None, goal="Select blue", history=[], decisions=[],
                   status="ready", started_at=time.perf_counter(), record=False, text_calls=[])
    choose_calls = []
    def fake_choose(*_):
        choose_calls.append(1)
        return {"choice": target["id"], "operation": "SELECT", "target": "1:1", "confidence": 1,
                "probabilities": {target["id"]: 1}, "latency_ms": 0, "usage": {}}
    original_choose = loop.choose
    loop.choose = fake_choose
    fault = "lose_select_result"
    try:
        try:
            list(a.run())
            raise AssertionError("unknown select outcome did not stop the loop")
        except RuntimeError as exc:
            assert "Dropdown execution" in str(exc)
        assert a.state["decision"] is None
        try:
            a.command("act", {"fingerprint": s["fingerprint"]})
            raise AssertionError("unknown decision replayed")
        except ValueError as exc:
            assert "Observe and choose" in str(exc)
        assert evaluate("window.selectChanges") == 1
        assert len(choose_calls) == 1
        return {"select_changed_before_lost_response": True, "select_change_count": 1,
                "decisions": 1, "automatic_replay": False, "classification": "adopt_guard"}
    finally:
        loop.choose = original_choose
        fault = None


def cap_and_geometry():
    evaluate("document.body.innerHTML='<div id=grid style=\"display:grid;grid-template-columns:repeat(25,35px)\"></div>';for(let i=0;i<300;i++){let b=document.createElement('button');b.textContent='B'+i;document.querySelector('#grid').append(b)}")
    s = b.observe(screenshot=False)
    assert s["omitted_actions"] > 0
    assert len([a for a in s["actions"] if a["kind"] == "click"]) == 250
    return {"omitted_actions": s["omitted_actions"], "retained_clicks": 250,
            "classification": "must_add_scoping_for_large_pages"}


for name, fn in [
    ("single_atomic_snapshot_and_labels", snapshot_contract),
    ("node_identity_replacement_and_stale_rejection", stable_identity),
    ("covered_target_rejected_before_input", refuses_covered),
    ("disabled_target_rejected_before_input", refuses_disabled),
    ("real_chinese_fill_click_native_select", real_fill_click_select),
    ("scoped_freshness_allows_unrelated_text_change", uncovered_mutation_identity),
    ("iframe_shadow_canvas_limits_confirmed", unsupported_surfaces),
    ("readonly_field_rejected", readonly_after_observation),
    ("missing_credentials_and_plain_operation", missing_credentials),
    ("unknown_select_execution_stops_without_replay", select_unknown_no_replay),
    ("candidate_cap_reports_truncation", cap_and_geometry),
]:
    check(name, fn)

Path(args.output).write_text(json.dumps({
    "upstream": "browser-use/jev-ultrafast",
    "commit": "86e0096bf086cc327dccfc365e6cf06af38ac7e6",
    "python": sys.version.split()[0], "cases": results,
    "passed": sum(r["outcome"] == "passed" for r in results),
    "failed": sum(r["outcome"] == "failed" for r in results),
    "boundary": "Unchanged upstream browser.py/snapshot.js/model.py/agent.py, localhost CDP transport adapter, owned system Chrome fixture. Browser Harness bootstrap and real Jev inference not tested.",
}, ensure_ascii=False, indent=2), encoding="utf-8")
raise SystemExit(any(r["outcome"] == "failed" for r in results))

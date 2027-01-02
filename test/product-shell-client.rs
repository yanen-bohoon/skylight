// Only the Windows integration runner launches this test binary as the Host child.
pub(crate) fn exercise_launch() {
    let rows = crate::ui_session::projects().unwrap();
    let report = std::path::Path::new(&rows[0].folders[0]).join("report");
    let error_report = report.clone();
    std::panic::set_hook(Box::new(move |info| {
        let _ = std::fs::write(&error_report, info.to_string());
    }));
    exercise();
    std::fs::write(report, "passed").unwrap();
}

fn exercise() {
    use crate::bench_live::*;
    use crate::logic_live::*;
    use crate::ui_session;
    use std::time::Duration;
    let timeout = Duration::from_secs(10);
    let rows = ui_session::projects().unwrap();
    assert_eq!(rows.len(), 1);
    if std::path::Path::new(&rows[0].folders[0]).join("stop-first").exists() {
        let stop = execute_logic_stop(&HostTarget::ui(0), &LogicStopRequest {
            stop_seq: 1, project_key: String::new(), session_id: String::new(),
        }, timeout);
        assert!(matches!(stop, LogicLiveResult::Stopped(Ok(ref result)) if result.confirmed_stopped));
        assert!(!ui_session::select("lab"));
        return;
    }
    let key = "lab";
    let denied = |epoch, params| {
        let reply = ui_session::call(epoch, "bench.list", params, false, timeout).unwrap();
        assert_eq!(reply.get("ok").and_then(Json::as_bool), Some(false), "{reply:?}");
    };
    denied(0, r#"{"project":"lab"}"#);
    assert!(!ui_session::select("unknown"));
    assert!(ui_session::select(key));
    let stale = ui_session::generation();
    assert!(ui_session::select(key));
    denied(stale, r#"{"project":"lab"}"#);
    denied(ui_session::generation(), r#"{"project":"other"}"#);
    denied(ui_session::generation(), r#"{"project":"lab","root":true}"#);
    let target = HostTarget::ui(ui_session::generation());
    let mut ui = BenchUi::unavailable();
    ui.set_active_project(key);
    let run = |ui: &mut BenchUi, op| {
        let id = if matches!(&op, LiveBenchOp::List { .. }) {
            ui.next_live_list_request(key)
        } else { ui.next_live_write_request(key) };
        let events = std::cell::RefCell::new(Vec::new());
        dispatch_bench_op(&target, id, op, |e| events.borrow_mut().push(e));
        for event in events.into_inner() {
            assert!(matches!(&event.result, LiveBenchResult::Listed(Ok(_)) |
                LiveBenchResult::Identified(Ok(_)) | LiveBenchResult::Bound(Ok(_)) |
                LiveBenchResult::Unbound(Ok(_))), "{event:?}");
            assert!(ui.apply_live_event(event.clone()), "{event:?}");
        }
    };
    run(&mut ui, LiveBenchOp::List { project_key: key.into() });
    // The role set is part of benchId. Each distinct set needs its own CAS lifecycle.
    for roles in [vec!["probe"], vec!["serial"], vec!["power"], vec!["logic"],
                  vec!["probe", "serial", "power", "logic"]] {
        let candidates = ui.live_inventory().unwrap().candidates.clone();
        assert_eq!(candidates.len(), 4);
        let candidate = |role: &str| candidates.iter()
            .find(|c| c.role.as_deref() == Some(role)).unwrap().candidate_id.clone();
        let probe = candidate("probe");
        assert!(ui.choose_candidate(&probe));
        run(&mut ui, LiveBenchOp::Identify {
            project_key: key.into(), candidate_id: probe.clone(), profile_ref: None, probe_ref: None,
        });
        if !roles.contains(&"probe") { assert!(ui.choose_candidate(&probe)); }
        for role in roles.iter().filter(|role| **role != "probe") {
            assert!(ui.choose_candidate(&candidate(role)));
        }
        let request = ui.live_bind_request().expect("verified slots");
        run(&mut ui, LiveBenchOp::Bind(request));
        let row = &ui.live_inventory().unwrap().benches[0];
        assert_eq!(row.bindings.len(), roles.len());
        for role in roles {
            let slot = row.bindings.iter().find(|b| b.role.as_str() == role).unwrap();
            let expected = candidates.iter().find(|c| c.candidate_id == candidate(role)).unwrap();
            assert_eq!(Some(&slot.stable_device_id), expected.stable_device_id.as_ref());
        }
        let unbind = LiveUnbindRequest {
            project_key: key.into(), bench_id: row.bench_id.clone(), expected_revision: row.binding_revision,
        };
        run(&mut ui, LiveBenchOp::Unbind(unbind));
        assert!(ui.live_inventory().unwrap().benches.is_empty());
    }
    let logic = |op| execute_logic_op(&target, &op, timeout);
    let listed = logic(LogicLiveOp::SessionList { project_key: key.into() });
    assert!(matches!(listed, LogicLiveResult::Listed(Ok(_))), "{listed:?}");
    let opened = logic(LogicLiveOp::SessionOpen {
        project_key: key.into(), device_ref: Some("skylight-probe:0123456789ABCDEF01234567".into()),
        stable_id: None, serial_number: None,
    });
    let LogicLiveResult::Opened(Ok(session)) = opened else { panic!("{opened:?}") };
    let session_id = session.session_id;
    let config = logic(LogicLiveOp::CaptureConfig {
        project_key: key.into(), session_id: session_id.clone(), width: 8, clk_src: 1,
        sample_count: 64, flags: 0, clk_param: 0, pattern_mask: 0,
        expected_device_ref: None, lease_id: None, revision: None,
    });
    assert!(matches!(config, LogicLiveResult::Configured(Ok(_))), "{config:?}");
    let capture = logic(LogicLiveOp::CaptureStartStream {
        project_key: key.into(), session_id: session_id.clone(),
        expected_device_ref: None, lease_id: None, revision: None,
    });
    assert!(matches!(capture, LogicLiveResult::Started(Ok(_))), "{capture:?}");
    let epoch = ui_session::generation();
    let pending = std::thread::spawn(move || execute_logic_op(
        &HostTarget::ui(epoch), &LogicLiveOp::SessionList { project_key: "lab".into() }, timeout,
    ));
    let marker = std::path::Path::new(&rows[0].folders[0]).join("enumerating");
    for _ in 0..200 {
        if marker.exists() { break; }
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(marker.exists());
    let stop = execute_logic_stop(&target, &LogicStopRequest {
        stop_seq: 1, project_key: key.into(), session_id,
    }, timeout);
    assert!(matches!(stop, LogicLiveResult::Stopped(Ok(ref result)) if result.confirmed_stopped), "{stop:?}");
    assert!(matches!(pending.join().unwrap(), LogicLiveResult::Listed(Err(_))));
    assert!(!ui_session::select(key));
}

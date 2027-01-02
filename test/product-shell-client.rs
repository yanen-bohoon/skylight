// Included in the disposable Windows acceptance build, inside the real Bench module.
pub fn exercise() {
    use crate::bench_live::*;
    use crate::logic_live::*;
    use crate::private_shell as pipe;
    use std::time::Duration;
    let timeout = Duration::from_secs(10);
    let rows = pipe::projects().unwrap();
    assert_eq!(rows.len(), 1);
    if std::path::Path::new(&rows[0].folders[0]).join("stop-first").exists() {
        let stop = execute_logic_stop(&HostTarget::private(0), &LogicStopRequest {
            stop_seq: 1, project_key: String::new(), session_id: String::new(),
        }, timeout);
        assert!(matches!(stop, LogicLiveResult::Stopped(Ok(ref result)) if result.confirmed_stopped));
        assert!(!pipe::select("lab"));
        return;
    }
    let key = "lab";
    let denied = |epoch, params| {
        let reply = pipe::call(epoch, "bench.list", params, false, timeout).unwrap();
        assert_eq!(reply.get("ok").and_then(Json::as_bool), Some(false), "{reply:?}");
    };
    denied(0, r#"{"project":"lab"}"#);
    assert!(!pipe::select("unknown"));
    assert!(pipe::select(key));
    let stale = pipe::generation();
    assert!(pipe::select(key));
    denied(stale, r#"{"project":"lab"}"#);
    denied(pipe::generation(), r#"{"project":"other"}"#);
    denied(pipe::generation(), r#"{"project":"lab","root":true}"#);
    let target = HostTarget::private(pipe::generation());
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
    let candidates = ui.live_inventory().unwrap().candidates.clone();
    assert_eq!(candidates.len(), 4, "{candidates:?}");
    for c in &candidates { assert!(ui.choose_candidate(&c.candidate_id), "{c:?}"); }
    let candidate_id = ui.live_slots[&BindingRole::Probe].clone();
    run(&mut ui, LiveBenchOp::Identify {
        project_key: key.into(), candidate_id, profile_ref: None, probe_ref: None,
    });
    let request = ui.live_bind_request().expect("verified slots");
    run(&mut ui, LiveBenchOp::Bind(request));
    let row = &ui.live_inventory().unwrap().benches[0];
    assert_eq!(row.bindings.len(), 4);
    let unbind = LiveUnbindRequest {
        project_key: key.into(), bench_id: row.bench_id.clone(), expected_revision: row.binding_revision,
    };
    run(&mut ui, LiveBenchOp::Unbind(unbind));
    assert!(ui.live_inventory().unwrap().benches.is_empty());
    let logic = |op| execute_logic_op(&target, &op, timeout);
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
    let epoch = pipe::generation();
    let pending = std::thread::spawn(move || execute_logic_op(
        &HostTarget::private(epoch), &LogicLiveOp::SessionList { project_key: "lab".into() }, timeout,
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
    assert!(!pipe::select(key));
}

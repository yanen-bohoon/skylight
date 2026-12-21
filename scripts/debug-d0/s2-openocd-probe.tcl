echo "== S2 probe begin =="
if {[catch {init} err]} {
    echo "init failed: $err"
    shutdown
    return
}
echo "== targets =="
targets
sleep 500

targets esp32s3.cpu0
echo "== cpu0 after init =="
if {[catch {curstate} state]} { echo "cpu0 curstate error: $state" } else { echo "cpu0 state=$state" }
targets esp32s3.cpu1
echo "== cpu1 after init =="
if {[catch {curstate} state]} { echo "cpu1 curstate error: $state" } else { echo "cpu1 state=$state" }

set halted 0
targets esp32s3.cpu0
echo "== halt =="
if {[catch {halt} err]} {
    echo "halt failed: $err"
} else {
    set halted 1
}
sleep 100

echo "== cpu0 halted =="
if {[catch {curstate} state]} { echo "cpu0 curstate error: $state" } else { echo "cpu0 state=$state" }
if {[catch {reg pc} value]} { echo "cpu0 pc error: $value" } else { echo "cpu0 $value" }
if {[catch {reg ps} value]} { echo "cpu0 ps error: $value" } else { echo "cpu0 $value" }
if {[catch {reg a1} value]} { echo "cpu0 a1 error: $value" } else { echo "cpu0 $value" }

targets esp32s3.cpu1
echo "== cpu1 halted =="
if {[catch {curstate} state]} { echo "cpu1 curstate error: $state" } else { echo "cpu1 state=$state" }
if {[catch {reg pc} value]} { echo "cpu1 pc error: $value" } else { echo "cpu1 $value" }
if {[catch {reg ps} value]} { echo "cpu1 ps error: $value" } else { echo "cpu1 $value" }

targets esp32s3.cpu0
echo "== resume =="
if {$halted} {
    if {[catch {resume} err]} { echo "resume failed: $err" } else { echo "resume ok" }
} else {
    echo "resume skipped (halt did not succeed)"
}
sleep 200
if {[catch {curstate} state]} { echo "cpu0 curstate error: $state" } else { echo "cpu0 state=$state" }
targets esp32s3.cpu1
if {[catch {curstate} state]} { echo "cpu1 curstate error: $state" } else { echo "cpu1 state=$state" }
echo "== S2 probe end =="
shutdown

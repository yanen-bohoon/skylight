#!/usr/bin/env python3
import sys, time
# args: N sleep_s flush_batch source_log
N = int(sys.argv[1]); sleep_s = float(sys.argv[2]); batch = int(sys.argv[3]); logpath = sys.argv[4]
out = sys.stdout
lf = open(logpath, 'w')
t0 = time.time()
try:
    for i in range(1, N + 1):
        out.write("BUSY-%05d payload-%s\n" % (i, 'x' * 24))
        lf.write("%d %.6f\n" % (i, time.time() - t0))
        if i % batch == 0:
            out.flush(); lf.flush()
        time.sleep(sleep_s)
    out.write("BUSY-DONE-%05d\n" % N)
    out.flush()
    lf.write("DONE %.6f\n" % (time.time() - t0))
finally:
    lf.close()

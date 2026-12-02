- Tests only, nothing changes for an instance: the instance test no longer times out waiting on its support status while
  the startup documentation index holds the test's own thread, and the Avalara paging tests build their 1,000 and 2,000
  transactions once each rather than rebuilding every earlier one for each (about 7 seconds down to 0.2), so neither runs
  out of time on a busy CI machine.

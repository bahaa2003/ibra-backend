'use strict';
// Authentication clock is injectable in isolated tests without changing MongoDB
// driver heartbeat/session clocks or waiting a day.
module.exports={now:()=>Date.now()};

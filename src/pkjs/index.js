var Clay = require('@rebble/clay');
var clayConfig = require('./config');
var clay = new Clay(clayConfig);

var stations = [];
var currentStationIdx = 0;
var currentTrainIdx = 0;
var isHoliday = false;
// File-wide special-date overrides: { 'YYYY-MM-DD': 'weekday'|'saturday'|'holiday' }.
// @HOLIDAY/@SATURDAY/@WEEKDAY lines before the first station apply to the
// whole file; inside a station block they apply to that station only.
var specialDates = {};

// State for keeping the displayed list fresh while the app stays open.
var lastRange = 30;
var lastMaxTrains = 15;
var parsedServiceDate = null;
var userBrowsed = false;
var fetchGeneration = 0;
var refreshTimer = null;

Pebble.addEventListener('ready', function(e) {
  fetchTrainData(true);
  if (!refreshTimer && typeof setInterval !== 'undefined') {
    // Re-window the already-fetched data (no network) so trains beyond the
    // initial range/max appear and a departed train advances automatically.
    refreshTimer = setInterval(refreshWindows, 30000);
  }
});

Pebble.addEventListener('webviewclosed', function(e) {
  console.log('Webview closed. Reloading settings and data...');
  fetchTrainData(true);
});

Pebble.addEventListener('appmessage', function(e) {
  var payload = e.payload;

  var toggleUrlKey   = (typeof messageKeys !== 'undefined') ? messageKeys.REQUEST_TOGGLE_URL : 'REQUEST_TOGGLE_URL';
  var nextKey        = (typeof messageKeys !== 'undefined') ? messageKeys.KEY_REQUEST_NEXT   : 'KEY_REQUEST_NEXT';
  var prevKey        = (typeof messageKeys !== 'undefined') ? messageKeys.KEY_REQUEST_PREV   : 'KEY_REQUEST_PREV';
  var switchKey      = (typeof messageKeys !== 'undefined') ? messageKeys.KEY_REQUEST_SWITCH : 'KEY_REQUEST_SWITCH';
  var addTimelineKey = (typeof messageKeys !== 'undefined') ? messageKeys.KEY_REQUEST_ADD_TIMELINE : 'KEY_REQUEST_ADD_TIMELINE';

  if (payload[addTimelineKey] !== undefined || payload.KEY_REQUEST_ADD_TIMELINE !== undefined) {
    addTrainToTimeline();
    return;
  }

  if (payload[toggleUrlKey] !== undefined || payload.REQUEST_TOGGLE_URL !== undefined) {
    var settings = JSON.parse(localStorage.getItem('clay-settings') || '{}');
    var currentUrlIdx = parseInt(settings.KEY_URL_INDEX || '0');
    if (isNaN(currentUrlIdx) || currentUrlIdx < 0 || currentUrlIdx > 4) currentUrlIdx = 0;

    var nextUrlIdx = currentUrlIdx;
    var foundValidUrl = false;

    for (var i = 1; i <= 5; i++) {
      var checkIdx = (currentUrlIdx + i) % 5;
      var checkUrl = settings['KEY_URL_' + checkIdx];
      if (checkUrl && checkUrl.trim() !== "") {
        nextUrlIdx = checkIdx;
        foundValidUrl = true;
        break;
      }
    }

    if (!foundValidUrl) {
      sendError('No URL set', 'Open settings');
      return;
    }

    settings.KEY_URL_INDEX = String(nextUrlIdx);
    localStorage.setItem('clay-settings', JSON.stringify(settings));

    currentStationIdx = 0;
    currentTrainIdx = 0;
    userBrowsed = false;

    getMainTimetable();
    return;
  }

  var isNext   = (payload[nextKey] !== undefined)   || (payload.KEY_REQUEST_NEXT !== undefined);
  var isPrev   = (payload[prevKey] !== undefined)   || (payload.KEY_REQUEST_PREV !== undefined);
  var isSwitch = (payload[switchKey] !== undefined) || (payload.KEY_REQUEST_SWITCH !== undefined);

  if (!stations || stations.length === 0) {
    // In an error / no-data state any button retries the fetch.
    if (isNext || isPrev || isSwitch) fetchTrainData(true);
    return;
  }
  clampIndices();

  if (isNext) {
    if (currentTrainIdx < stations[currentStationIdx].trains.length - 1) {
      currentTrainIdx++;
      userBrowsed = true;
      sendToPebble();
    }
  } else if (isPrev) {
    if (currentTrainIdx > 0) {
      currentTrainIdx--;
      userBrowsed = true;
      sendToPebble();
    }
  } else if (isSwitch) {
    currentStationIdx = (currentStationIdx + 1) % stations.length;
    userBrowsed = false;
    findNearestTrain();
    sendToPebble();
  }
});

function clampIndices() {
  if (currentStationIdx < 0) currentStationIdx = 0;
  if (currentStationIdx >= stations.length) currentStationIdx = stations.length - 1;
  var trains = (stations[currentStationIdx] && stations[currentStationIdx].trains) || [];
  if (currentTrainIdx < 0) currentTrainIdx = 0;
  if (currentTrainIdx >= trains.length) currentTrainIdx = Math.max(0, trains.length - 1);
}

function currentTrain() {
  var st = stations[currentStationIdx];
  if (!st || !st.trains || st.trains.length === 0) return null;
  return st.trains[currentTrainIdx] || null;
}

function trainKey(train) {
  if (!train) return '';
  return train.hour + ':' + train.min + '|' + train.dest + '|' + train.type;
}

// Minutes/seconds on the 04:00-based service day (04:00 = 240, 27:59 = 1679).
function serviceNow() {
  var now = new Date();
  var hour = now.getHours();
  if (hour < 4) hour += 24;
  return {
    totalMin: hour * 60 + now.getMinutes(),
    totalSec: hour * 3600 + now.getMinutes() * 60 + now.getSeconds()
  };
}

function addTrainToTimeline() {
  var st = stations[currentStationIdx];
  if (!st || !st.trains || st.trains.length === 0) {
    sendTimelineResult(0);
    return;
  }
  var train = st.trains[currentTrainIdx];
  if (!train) {
    sendTimelineResult(0);
    return;
  }

  var now = new Date();
  var targetDate = new Date(now.getFullYear(), now.getMonth(), now.getDate());

  if (now.getHours() >= 4 && train.hour >= 24) {
    targetDate.setDate(targetDate.getDate() + 1);
  }

  var actualHour = train.hour % 24;
  targetDate.setHours(actualHour, train.min, 0, 0);

  if (targetDate.getTime() <= now.getTime()) {
    // Already departed: do not create a pin in the past.
    sendTimelineResult(2);
    return;
  }

  var typeText = train.type || "";
  var destText = train.dest || "";
  var timeText = ("0" + actualHour).slice(-2) + ":" + ("0" + train.min).slice(-2);
  var title = (timeText + " " + (st.name || "Train")).trim();
  var subtitle = (typeText + " " + destText).trim();

  var rawNote = train.note1 || "";
  var noteText = rawNote.replace(/\\n|\n/g, ' ').trim();
  if (noteText) subtitle = subtitle ? subtitle + " / " + noteText : noteText;

  // Deterministic ID: holding the button again updates the same pin
  // instead of creating duplicates.
  var pinSeed = (st.name || "") + "|" + targetDate.toISOString() + "|" + destText + "|" + typeText;
  var hash = 5381;
  for (var i = 0; i < pinSeed.length; i++) {
    hash = ((hash << 5) + hash + pinSeed.charCodeAt(i)) >>> 0;
  }
  var pinId = "train2time-" + hash.toString(16);
  var pin = {
    "id": pinId,
    "time": targetDate.toISOString(),
    "layout": {
      "type": "genericPin",
      "title": title,
      "subtitle": subtitle,
      "tinyIcon": "system://images/NOTIFICATION_LIGHTHOUSE"
    }
  };

  Pebble.getTimelineToken(function(token) {
    var xhr = new XMLHttpRequest();
    xhr.open("PUT", "https://timeline-api.rebble.io/v1/user/pins/" + pinId, true);
    xhr.setRequestHeader("Content-Type", "application/json");
    xhr.setRequestHeader("X-User-Token", token);
    xhr.onload = function() {
      sendTimelineResult(xhr.status === 200 ? 1 : 0);
    };
    xhr.onerror = function() {
      sendTimelineResult(0);
    };
    xhr.send(JSON.stringify(pin));
  }, function(err) {
    sendTimelineResult(0);
  });
}

function sendTimelineResult(status) {
  var dict = {};
  var key = (typeof messageKeys !== 'undefined') ? messageKeys.KEY_TIMELINE_RESULT : 'KEY_TIMELINE_RESULT';
  dict[key] = status;
  Pebble.sendAppMessage(dict, function(e) {}, function(e) {});
}

function fetchTrainData(resetSelection) {
  if (resetSelection) {
    currentStationIdx = 0;
    currentTrainIdx = 0;
    userBrowsed = false;
  }
  var settings = JSON.parse(localStorage.getItem('clay-settings') || '{}');
  var useHolidayApi = (settings.KEY_HOLIDAY_CONFIG === "1");

  if (useHolidayApi) {
    var holidayApiUrl = "https://holidays-jp.github.io/api/v1/date.json";
    var xhrH = new XMLHttpRequest();
    xhrH.open("GET", holidayApiUrl, true);
    xhrH.onload = function() {
      try {
        if (xhrH.status === 200) {
          var holidays = JSON.parse(xhrH.responseText);
          isHoliday = !!holidays[getTodayString()];
        }
      } catch (err) {
        console.log('Holiday API parse failed: ' + err);
      }
      getMainTimetable();
    };
    xhrH.onerror = function() { getMainTimetable(); };
    xhrH.send();
  } else {
    isHoliday = false;
    getMainTimetable();
  }
}

function getTodayString() {
  var now = new Date();
  if (now.getHours() < 4) now.setDate(now.getDate() - 1);
  return now.getFullYear() + "-" + ("0" + (now.getMonth() + 1)).slice(-2) + "-" + ("0" + now.getDate()).slice(-2);
}

function getMainTimetable() {
  var settings = JSON.parse(localStorage.getItem('clay-settings') || '{}');
  var index = settings.KEY_URL_INDEX || '0';
  var url = settings['KEY_URL_' + index] || '';
  var generation = ++fetchGeneration;

  if (!url || url.trim() === '') {
    stations = [];
    parsedServiceDate = null;
    sendError('No URL set', 'Open settings');
    return;
  }

  var xhr = new XMLHttpRequest();
  xhr.open("GET", url, true);
  xhr.onload = function() {
    if (generation !== fetchGeneration) return; // superseded by a newer fetch
    if (xhr.status === 200) {
      var range = parseInt(settings.KEY_RANGE) || 30;
      parseMarkdown(xhr.responseText, range, settings);
      if (!stations || stations.length === 0) {
        parsedServiceDate = null;
        sendError('No stations', 'Check timetable data');
        return;
      }
      clampIndices();
      userBrowsed = false;
      findNearestTrain();
      sendToPebble();
    } else {
      stations = [];
      parsedServiceDate = null;
      sendError('Fetch failed', 'HTTP ' + xhr.status);
    }
  };
  xhr.onerror = function() {
    if (generation !== fetchGeneration) return;
    console.log("Timetable fetch failed");
    stations = [];
    parsedServiceDate = null;
    sendError('Fetch failed', 'Network error');
  };
  xhr.send();
}

// KEY_HOUR -2 marks an error state on the watch (distinct from -1: no trains).
function sendError(title, note) {
  var dict = {
    'KEY_STATION': 'Train 2 Time',
    'KEY_ICON': 15,
    'KEY_DEST': title,
    'KEY_HOUR': -2,
    'KEY_MIN': 0,
    'KEY_NOTE1': note || '',
    'KEY_TYPE_TEXT': '',
    'KEY_TYPE_COLOR': 0x000000,
    'KEY_TYPE_BG_COLOR': 0xFFFFFF
  };
  Pebble.sendAppMessage(dict, function(e) {}, function(e) {});
}

function parseDateList(text) {
  return text.split(',')
    .map(function(d) { return d.trim(); })
    .filter(function(d) { return /^\d{4}-\d{2}-\d{2}$/.test(d); });
}

// Returns a 0xRRGGBB number, or null when the text is not a hex color.
function parseHexColor(text) {
  if (typeof text !== 'string') return null;
  var m = text.trim().match(/^(?:#|0x)?([0-9a-fA-F]{6})$/);
  if (!m) return null;
  return parseInt(m[1], 16);
}

function parseMarkdown(text, range, settings) {
  settings = settings || {};
  lastRange = range || 30;
  lastMaxTrains = parseInt(settings.KEY_MAX_TRAINS) || 15;

  var lines = String(text || '').split('\n');
  stations = [];
  specialDates = {};
  var currentStation = null;
  var currentMode = "";

  for (var i = 0; i < lines.length; i++) {
    var line = lines[i].trim();
    // Comment lines, and trailing comments preceded by a space. A '//'
    // inside a value (e.g. a URL in the note) is kept.
    if (line.indexOf('//') === 0) continue;
    var commentIdx = line.indexOf(' //');
    if (commentIdx !== -1) line = line.substring(0, commentIdx).trim();
    if (!line) continue;

    var specialMatch = line.match(/^@(HOLIDAYDAY|HOLIDAY|SATURDAY|WEEKDAY)\s*:/i);
    if (specialMatch) {
      // @HOLIDAYDAY is accepted as an alias: it appeared in the store
      // description sample, so data copied from there keeps working.
      // Case-insensitive. Before the first station the line applies to the
      // whole file; inside a station block, to that station only. For the
      // same date, the last line written wins.
      var specialMode = specialMatch[1].toLowerCase();
      if (specialMode === 'holidayday') specialMode = 'holiday';
      var specialTarget = currentStation ? currentStation.specialDates : specialDates;
      var specialList = parseDateList(line.substring(line.indexOf(':') + 1));
      for (var d = 0; d < specialList.length; d++) {
        specialTarget[specialList[d]] = specialMode;
      }
    } else if (line.indexOf('### ') === 0) {
      if (!currentStation) { currentMode = ""; continue; }
      currentMode = line.replace('### ', '').trim().toLowerCase();
      // Reuse an existing mode so the same heading can be split into
      // several blocks (e.g. one block per line being merged).
      if (!currentStation.modes[currentMode]) {
        currentStation.modes[currentMode] = { trains: [], color: null };
      }
    } else if (line.indexOf('#### ') === 0) {
      var color = parseHexColor(line.replace('#### ', '').trim());
      if (color !== null && currentStation && currentMode && currentStation.modes[currentMode]) {
        currentStation.modes[currentMode].color = color;
      }
    } else if (line.indexOf('## ') === 0) {
      if (currentStation) {
        var icon = parseInt(line.replace('## ', '').trim(), 10);
        currentStation.icon = (icon >= 0 && icon <= 15) ? icon : 1;
      }
    } else if (line.indexOf('# ') === 0) {
      currentStation = { name: line.replace('# ', '').trim(), icon: 1, modes: {}, specialDates: {} };
      currentMode = "";
      stations.push(currentStation);
    } else if (line.indexOf('- ') === 0 && currentStation && currentMode && currentStation.modes[currentMode]) {
      var parts = line.replace('- ', '').split(',');
      if (parts.length >= 2) {
        var timeMatch = parts[0].trim().match(/^(\d{1,2}):(\d{2})$/);
        if (!timeMatch) continue;
        var h = parseInt(timeMatch[1], 10);
        var min = parseInt(timeMatch[2], 10);
        // Service day runs 04:00-27:59; 00:00-03:59 mean 24:00-27:59.
        if (h > 27 || min > 59) continue;
        if (h < 4) h += 24;
        var typeColor = parseHexColor(parts[4] ? parts[4].trim() : '');
        var typeBgColor = parseHexColor(parts[5] ? parts[5].trim() : '');
        currentStation.modes[currentMode].trains.push({
          hour: h,
          min: min,
          dest: parts[1] ? parts[1].trim() : "",
          type: parts[2] ? parts[2].trim() : "",
          note1: parts[3] ? parts[3].trim() : "",
          typeColor: (typeColor !== null) ? typeColor : 0x000000,
          typeBgColor: (typeBgColor !== null) ? typeBgColor : 0xFFFFFF
        });
      }
    }
  }

  var now = new Date();
  var day = now.getDay();
  if (now.getHours() < 4) { now.setDate(now.getDate() - 1); day = now.getDay(); }
  var todayStr = getTodayString();
  parsedServiceDate = todayStr;
  for (var s = 0; s < stations.length; s++) {
    var st = stations[s];
    // Station-specific override wins over the file-wide one; either wins
    // over the calendar (and the holiday API).
    var forcedMode = st.specialDates[todayStr] || specialDates[todayStr] || null;
    var selectedData = null;

    if (forcedMode === 'weekday') {
      selectedData = st.modes["weekday"];
    } else if (forcedMode === 'holiday' || (!forcedMode && (isHoliday || day === 0))) {
      if (st.modes["holiday"] && st.modes["holiday"].trains.length > 0) {
        selectedData = st.modes["holiday"];
      } else {
        selectedData = st.modes["weekday"];
      }
    } else if (forcedMode === 'saturday' || (!forcedMode && day === 6)) {
      if (st.modes["saturday"] && st.modes["saturday"].trains.length > 0) {
        selectedData = st.modes["saturday"];
      } else if (st.modes["holiday"] && st.modes["holiday"].trains.length > 0) {
        selectedData = st.modes["holiday"];
      } else {
        selectedData = st.modes["weekday"];
      }
    } else {
      selectedData = st.modes["weekday"];
    }

    st.highlightColor = (selectedData) ? selectedData.color : null;
    // Keep the full sorted list; the visible window is derived from it
    // and can be recomputed as time passes without refetching.
    st.allTrains = (selectedData) ? selectedData.trains.slice() : [];
    st.allTrains.sort(function(a, b) { return (a.hour * 60 + a.min) - (b.hour * 60 + b.min); });
    applyWindow(st);
  }
}

// Visible trains: from 5 minutes ago to lastRange minutes ahead, at most
// lastMaxTrains. Sorting happens before slicing (in parseMarkdown), so
// merging several lines in any file order keeps the earliest trains.
function applyWindow(st) {
  var nowTotalMin = serviceNow().totalMin;
  var all = st.allTrains || [];
  st.trains = all.filter(function(t) {
    var tMin = t.hour * 60 + t.min;
    return (tMin >= (nowTotalMin - 5) && tMin <= (nowTotalMin + lastRange));
  }).slice(0, lastMaxTrains);

  if (st.trains.length === 0) {
    for (var i = 0; i < all.length; i++) {
      if (all[i].hour * 60 + all[i].min >= nowTotalMin) {
        st.trains.push(all[i]);
        break;
      }
    }
  }
}

function refreshWindows() {
  if (!stations || stations.length === 0) return;

  // Service day rolled over (04:00): weekday/holiday selection may change.
  if (parsedServiceDate && getTodayString() !== parsedServiceDate) {
    fetchTrainData(false);
    return;
  }

  clampIndices();
  var before = currentTrain();
  var beforeKey = trainKey(before);
  var nowSec = serviceNow().totalSec;

  for (var s = 0; s < stations.length; s++) applyWindow(stations[s]);

  var st = stations[currentStationIdx];
  var departedLongAgo = before && !userBrowsed &&
    (nowSec - (before.hour * 3600 + before.min * 60) > 180);

  if (departedLongAgo) {
    // Advance to the next train that has not departed yet.
    var nextIdx = -1;
    for (var i = 0; i < st.trains.length; i++) {
      if (st.trains[i].hour * 3600 + st.trains[i].min * 60 > nowSec) { nextIdx = i; break; }
    }
    if (nextIdx !== -1) currentTrainIdx = nextIdx;
    else findNearestTrain();
  } else if (before) {
    var keptIdx = -1;
    for (var j = 0; j < st.trains.length; j++) {
      if (trainKey(st.trains[j]) === beforeKey) { keptIdx = j; break; }
    }
    if (keptIdx !== -1) currentTrainIdx = keptIdx;
    else findNearestTrain();
  } else {
    findNearestTrain();
  }

  if (trainKey(currentTrain()) !== beforeKey) sendToPebble();
}

function findNearestTrain() {
  if (!stations || stations.length === 0) { currentTrainIdx = 0; return; }
  clampIndices();
  var nowTotalMin = serviceNow().totalMin;
  var currentTrains = stations[currentStationIdx].trains;
  if (!currentTrains || currentTrains.length === 0) { currentTrainIdx = 0; return; }
  var foundIdx = -1;
  for (var i = 0; i < currentTrains.length; i++) {
    if (currentTrains[i].hour * 60 + currentTrains[i].min >= nowTotalMin) { foundIdx = i; break; }
  }
  currentTrainIdx = (foundIdx !== -1) ? foundIdx : currentTrains.length - 1;
}

function parseColor(val) {
  if (typeof val === 'number' && !isNaN(val)) return val;
  if (typeof val === 'string') {
    var color = parseHexColor(val);
    if (color !== null) return color;
    var n = parseInt(val.replace(/^0x/i, ''), 16);
    return isNaN(n) ? 0 : n;
  }
  return 0;
}

// Truncate to a UTF-8 byte budget without splitting a character, so the
// watch buffers (station/type 64B, dest/note 128B) never see broken UTF-8
// and the whole AppMessage stays well under the 512B inbox.
function truncateUtf8(text, maxBytes) {
  text = String(text || '');
  var bytes = 0;
  var out = '';
  for (var i = 0; i < text.length; i++) {
    var code = text.charCodeAt(i);
    var charBytes;
    var charLen = 1;
    if (code < 0x80) charBytes = 1;
    else if (code < 0x800) charBytes = 2;
    else if (code >= 0xD800 && code <= 0xDBFF && i + 1 < text.length) {
      charBytes = 4; charLen = 2; // surrogate pair
    } else charBytes = 3;
    if (bytes + charBytes > maxBytes) break;
    bytes += charBytes;
    out += text.substr(i, charLen);
    i += charLen - 1;
  }
  return out;
}

function sendToPebble() {
  clampIndices();
  var st = stations[currentStationIdx];
  if (!st) return;
  var settings = JSON.parse(localStorage.getItem('clay-settings') || '{}');
  var train = (st.trains && st.trains.length > 0) ? st.trains[currentTrainIdx] : null;

  var watch_info = Pebble.getActiveWatchInfo ? Pebble.getActiveWatchInfo() : null;
  var platform = watch_info ? watch_info.platform : 'basalt';

  var highlightColor = (st.highlightColor !== null && st.highlightColor !== undefined)
    ? st.highlightColor
    : parseColor(settings.KEY_HIGHLIGHT_COLOR);

  var dict = {
    'KEY_STATION': truncateUtf8(st.name, 60),
    'KEY_ICON': st.icon,
    'KEY_HIGHLIGHT_COLOR': highlightColor
  };

  if (train) {
    if (platform === 'emery' || platform === 'gabbro') {
      dict['KEY_TYPE_TEXT'] = truncateUtf8(train.type || "", 60);
      dict['KEY_DEST'] = truncateUtf8(train.dest || "", 120);
      dict['KEY_TYPE_COLOR'] = train.typeColor;
      dict['KEY_TYPE_BG_COLOR'] = train.typeBgColor;
    } else {
      dict['KEY_DEST'] = truncateUtf8((train.type ? train.type + " / " : "") + train.dest, 120);
    }

    dict['KEY_HOUR'] = train.hour;
    dict['KEY_MIN'] = train.min;
    dict['KEY_NOTE1'] = truncateUtf8(train.note1 || "", 120);
  } else {
    dict['KEY_DEST'] = "";
    dict['KEY_HOUR'] = -1;
    dict['KEY_MIN'] = 0;
    dict['KEY_NOTE1'] = "";
    dict['KEY_TYPE_TEXT'] = "";
    dict['KEY_TYPE_COLOR'] = 0x000000;
    dict['KEY_TYPE_BG_COLOR'] = 0xFFFFFF;
  }

  Pebble.sendAppMessage(dict, function(e) {
    console.log('Sent');
  }, function(e) {
    console.log('Failed, retrying once');
    setTimeout(function() {
      Pebble.sendAppMessage(dict, function(e2) {}, function(e2) {
        console.log('Failed again');
      });
    }, 500);
  });
}

// Public landmarks for the demo. Real property codes never become map destinations.
const demoStops = [
  { name: 'Berlin Hauptbahnhof', time: '09:00', x: 26, y: 24 },
  { name: 'Brandenburg Gate', time: '10:15', x: 50, y: 51 },
  { name: 'Potsdamer Platz', time: '11:30', x: 54, y: 79 }
];

function directions(destination, origin, waypoint) {
  const url = new URL('https://www.google.com/maps/dir/');
  url.searchParams.set('api', '1');
  url.searchParams.set('destination', destination + ', Berlin');
  if (origin) url.searchParams.set('origin', origin + ', Berlin');
  if (waypoint) url.searchParams.set('waypoints', waypoint + ', Berlin');
  return url.href;
}

function drawMap() {
  const canvas = document.getElementById('demoMapCanvas');
  const context = canvas.getContext('2d');
  if (!context) return;
  function paint(path, color, width) {
    context.lineWidth = width;
    context.strokeStyle = color;
    context.stroke(new Path2D(path));
  }
  context.lineJoin = context.lineCap = 'round';
  context.fillStyle = '#eaeef0';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.fillStyle = '#d6e5d6';
  context.fill(new Path2D('M 0 260 L 255 237 L 326 265 L 326 372 L 254 470 L 0 469 Z M 571 0 L 720 0 L 720 148 L 638 139 Z'));
  const neighborhoodStreets = 'M 0 55 L 170 44 L 287 58 L 430 43 L 720 56 M 0 96 L 157 88 L 272 100 L 420 91 L 720 109 M 49 0 L 54 148 L 21 242 L 22 540 M 116 0 L 119 142 L 84 274 M 276 0 L 259 116 L 290 242 M 343 0 L 323 170 L 348 249 M 429 0 L 418 223 L 443 382 L 431 540 M 487 0 L 477 312 L 495 434 L 482 540 M 558 0 L 548 541 M 619 133 L 608 540 M 680 123 L 666 540 M 0 202 L 181 209 L 405 184 L 720 183 M 29 244 L 233 250 L 405 232 L 720 229 M 332 322 L 720 316 M 301 363 L 720 370 M 272 415 L 720 416 M 215 464 L 720 467 M 0 510 L 720 509';
  paint(neighborhoodStreets, '#fff', 6);
  paint('M 0 167 C 100 190 127 183 174 161 S 229 145 272 177 S 356 205 408 152 S 536 109 624 153 S 683 151 720 137', '#b4d6e3', 20);
  paint('M 0 284 L 253 267 L 358 275 L 720 268 M 192 0 L 189 136 L 277 221 L 352 270 L 352 363 L 390 427 L 402 540 M 0 482 L 224 479 L 390 427 L 720 427', '#cbd0d9', 13);
  paint('M 0 284 L 253 267 L 358 275 L 720 268 M 192 0 L 189 136 L 277 221 L 352 270 L 352 363 L 390 427 L 402 540 M 0 482 L 224 479 L 390 427 L 720 427', '#fff', 9);
  const points = demoStops.map(({ x, y }) => [canvas.width * x / 100, canvas.height * y / 100]);
  const route = 'M ' + points[0].join(' ') + ' L 208 165 L 277 221 L ' + points[1].join(' ') + ' L 354 363 L ' + points[2].join(' ');
  paint(route, '#fff', 12);
  paint(route, '#7645c3', 6);
}

function setupDemo() {
  const map = document.getElementById('demoMap');
  const list = document.getElementById('demoStops');
  if (list.children.length) return;
  drawMap();
  document.getElementById('demoRouteLink').href = directions(demoStops[2].name, demoStops[0].name, demoStops[1].name);
  const pins = [], stopButtons = [];
  function select(index) {
    demoStops.forEach((_, i) => {
      const selected = index === i;
      pins[i].setAttribute('aria-pressed', String(selected));
      stopButtons[i].setAttribute('aria-pressed', String(selected));
      list.children[i].classList.toggle('selected-stop', selected);
    });
  }
  demoStops.forEach((stop, i) => {
    const pin = document.createElement('button');
    pin.type = 'button';
    pin.className = 'visit-pin';
    pin.style.left = stop.x + '%';
    pin.style.top = stop.y + '%';
    pin.textContent = i + 1;
    pin.setAttribute('aria-label', `Demo stop ${i + 1}, ${stop.name}`);
    pin.onclick = () => select(i);
    pins.push(pin);
    map.append(pin);

    const row = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'visit-stop';
    const number = document.createElement('span');
    number.className = 'visit-stop-number';
    number.textContent = i + 1;
    const details = document.createElement('span');
    const title = document.createElement('strong');
    title.textContent = stop.name;
    const time = document.createElement('small');
    time.textContent = stop.time + (i === 0 ? ' · Next demo stop' : '');
    details.append(time, title);
    button.append(number, details);
    button.onclick = () => select(i);
    stopButtons.push(button);
    const link = document.createElement('a');
    link.className = 'visit-stop-directions';
    link.href = directions(stop.name);
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = 'Directions';
    link.setAttribute('aria-label', 'Directions to demo stop ' + stop.name);
    row.append(button, link);
    list.append(row);
  });
  select(0);
}

export function scheduledVisits(issues, handle) {
  return issues
    .filter(issue => issue.workerHandle === handle && issue.state !== 'done' && Number(issue.taskScheduledAt) > 0)
    .sort((a, b) => a.taskScheduledAt - b.taskScheduledAt);
}

export function visitDirections(address) {
  const url = new URL('https://www.google.com/maps/dir/');
  url.searchParams.set('api','1');
  url.searchParams.set('destination',address);
  return url.href;
}

export function renderVisitMap(issues, handle, formatTime) {
  setupDemo();
  const now = Date.now();
  const visits = scheduledVisits(issues, handle);
  const nextVisit = visits.find(visit => visit.taskScheduledAt >= now);
  const list = document.getElementById('workerVisitSchedule');
  const note = document.getElementById('visitScheduleNote');
  note.textContent = visits.length
    ? 'Visits are ordered by appointment time.'
    : 'No assigned visits are scheduled yet.';
  list.replaceChildren(...visits.map(visit => {
    const row = document.createElement('li');
    const title = document.createElement('strong');
    title.textContent = visit.propertyCode;
    const time = document.createElement('time');
    time.dateTime = new Date(Number(visit.taskScheduledAt)).toISOString();
    time.textContent = formatTime(Number(visit.taskScheduledAt));
    const status = document.createElement('span');
    if (visit === nextVisit) {
      row.classList.add('next-visit');
      status.textContent = 'Next visit';
    } else if (visit.taskScheduledAt < now) {
      status.textContent = 'Past appointment · Still open';
    }
    row.append(title, time, status);
    const detail = document.createElement('span');
    detail.textContent = visit.problem;
    row.append(detail);
    if (visit.propertyAddress) {
      const link = document.createElement('a');
      link.className = 'visit-stop-directions';
      link.href = visitDirections(visit.propertyAddress);
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = 'Directions · '+visit.propertyAddress;
      row.append(link);
    } else {
      const missing = document.createElement('small');
      missing.textContent = 'Ask the office for the street address.';
      row.append(missing);
    }
    return row;
  }));
}

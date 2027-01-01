#!/usr/bin/env node
'use strict';
/* Pingy Lite — website/DNS/SSL/TCP report + monitor, single file, zero deps.
   Node >= 18 (20+ recommended). See README.md.                        */
const dns = require('dns').promises;
const net = require('net');
const http = require('http');
const https = require('https');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { URL } = require('url');

const VERSION = '1.0.0';
const STARTED_AT = new Date().toISOString();
const UA = `PingyLite/${VERSION} (+nocloud/single-file)`;
const SERVICE = {21:'FTP',22:'SSH',23:'Telnet',25:'SMTP',53:'DNS',80:'HTTP',110:'POP3',143:'IMAP',443:'HTTPS',465:'SMTPS',587:'SMTP submission',993:'IMAPS',995:'POP3S',1723:'PPTP',3306:'MySQL',3389:'RDP',5432:'PostgreSQL',6379:'Redis',8000:'HTTP alt',8080:'HTTP proxy/alt',8443:'HTTPS alt',9000:'',10000:'',27017:'MongoDB'};
const COMMON_PORTS = [21,22,23,25,53,80,110,143,443,465,587,993,995,3306,3389,5432,6379,8000,8080,8443];

const now = () => Date.now();
const msRound = n => (n == null || !isFinite(n)) ? null : Math.round(n);
const sleep = ms => new Promise(r => setTimeout(r, ms));
function stats(arr) {
  const a = arr.filter(v => typeof v === 'number').sort((x, y) => x - y);
  if (!a.length) return {count:0};
  const pct = p => a[Math.min(a.length - 1, Math.ceil(p / 100 * a.length) - 1)];
  return {count:a.length, min:msRound(a[0]), avg:msRound(a.reduce((s,v)=>s+v,0)/a.length),
          p50:msRound(pct(50)), p95:msRound(pct(95)), max:msRound(a[a.length-1])};
}
function classifyErr(e) {
  const c = (e && e.code) || '';
  if (c === 'TIMEOUT' || c === 'ETIMEDOUT') return 'filtered';
  if (c === 'ECONNREFUSED') return 'closed';
  if (c === 'ENETUNREACH' || c === 'EHOSTUNREACH') return 'unreachable';
  if (c === 'ENOTFOUND' || c === 'EAI_AGAIN') return 'dns-error';
  if (c === 'ECONNRESET') return 'closed';
  return 'error';
}

/* ---------------- target parsing ---------------- */
function parseTarget(input, optPort) {
  if (!input) throw new Error('target kosong');
  let scheme = null, hostname = '', port = null, path = '/', explicitScheme = false, explicitPort = false;
  const raw = String(input).trim();
  if (/^https?:\/\//i.test(raw)) {
    const u = new URL(raw); explicitScheme = true; scheme = u.protocol.slice(0, -1).toLowerCase();
    hostname = u.hostname; port = u.port ? Number(u.port) : null; path = (u.pathname || '/') + u.search;
    if (u.port) explicitPort = true;
  } else if (/:\/\//.test(raw)) {
    throw new Error('hanya skema http/https didukung untuk report web: ' + raw);
  } else if (raw.startsWith('[')) {                       // [ipv6]:port
    const u = new URL('http://' + raw); hostname = u.hostname; port = u.port ? Number(u.port) : null;
    if (u.port) explicitPort = true;
  } else if (/^[^/\s]+:\d+$/.test(raw) && !net.isIPv6(raw)) {
    const i = raw.lastIndexOf(':'); hostname = raw.slice(0, i); port = Number(raw.slice(i + 1)); explicitPort = true;
  } else {
    hostname = raw.split('/')[0];
  }
  hostname = hostname.replace(/\.$/, '');
  if (optPort) { port = Number(optPort); explicitPort = true; }
  if (!scheme) {
    if (port === 443 || port === 8443) scheme = 'https';
    else if (port === 80 || port === 8080) scheme = 'http';
    else if (!explicitPort) scheme = 'https';
    else scheme = null;                                  // tcp-only, e.g. host:22
  }
  if (!port) port = scheme === 'http' ? 80 : 443;
  const doHttp = explicitScheme || !scheme ? !!scheme : [80,443,8080,8443].includes(port);
  return {input: raw, scheme, hostname, port, path, explicitPort, explicitScheme,
          isIP: net.isIP(hostname), doHttp: explicitScheme ? true : doHttp};
}
const SLD = new Set(['co','com','org','net','ac','or','go','sch','web','my','biz','info','id','au','uk','nz','jp','kr','sg','my','th','vn','ph','in','co.uk']);
function registrableDomain(host) {
  if (!host || net.isIP(host)) return null;
  const p = host.replace(/^www\./, '').split('.').filter(Boolean);
  if (p.length < 2) return p[0] || null;
  const last2 = p.slice(-2).join('.'), last3 = p.slice(-3).join('.');
  return (SLD.has(p[p.length-2]) && p.length >= 3) ? last3 : last2;
}

/* ---------------- DNS ---------------- */
async function dnsAll(hostname, timeout = 5000) {
  if (net.isIP(hostname)) return {A: net.isIP(hostname) === 4 ? [hostname] : [], AAAA: net.isIP(hostname) === 6 ? [hostname] : [], _ip:true};
  const r = new dns.Resolver({timeout, tries: 2});
  const jobs = {A:['resolve4',hostname], AAAA:['resolve6',hostname], CNAME:['resolveCname',hostname],
    MX:['resolveMx',hostname], NS:['resolveNs',hostname], TXT:['resolveTxt',hostname],
    SOA:['resolveSoa',hostname], CAA:['resolveCaa',hostname]};
  const out = {}, errs = {};
  await Promise.all(Object.entries(jobs).map(async ([k,[fn,arg]]) => {
    try {
      const v = await r[fn](arg);
      out[k] = k === 'MX' ? v.sort((a,b)=>a.priority-b.priority)
               : k === 'TXT' ? v.map(x => Array.isArray(x) ? x.join('') : String(x))
               : k === 'CAA' ? v.map(x => `${x.issue || x.issuewild || x.qualifier || ''} ${x.value || ''}`.trim())
               : k === 'SOA' ? {...v, primary:v.nsname, minimum:v.minttl}
               : v;
    } catch (e) { out[k] = k === 'SOA' ? null : []; if (!['ENOTFOUND','ENODATA'].includes(e.code)) errs[k] = e.code || e.message; }
  }));
  if (Object.keys(errs).length) out._errors = errs;
  return out;
}
async function authoritative(domain, nsList, timeout = 3000) {
  if (!domain || !Array.isArray(nsList) || !nsList.length) return null;
  const sys = new dns.Resolver({timeout: 4000, tries: 1});
  const rows = await Promise.all(nsList.map(async ns => {
    const t0 = now(); let ip = null;
    try { const a = await sys.resolve4(ns); ip = a[0]; } catch (_) {
      try { ip = (await sys.resolve6(ns))[0]; } catch (_) {}
    }
    if (!ip) return {ns, ip:null, ok:false, error:'NS tidak ter-resolve', ms:msRound(now()-t0)};
    try {
      const r = new dns.Resolver({timeout, tries: 1}); r.setServers([ip]);
      const [soa, a] = await Promise.all([r.resolveSoa(domain), r.resolve4(domain).catch(()=>[])]);
      return {ns, ip, ok:true, ms:msRound(now()-t0), soaSerial:soa.serial, mname:soa.nsname, rname:soa.hostmaster,
              expires:soa.expire, minimum:soa.minttl, retry:soa.retry, refresh:soa.refresh,
              answerA:a.length ? a.join(',') : '(kosong)'};
    } catch (e) { return {ns, ip, ok:false, ms:msRound(now()-t0), error:e.code || e.message}; }
  }));
  const serials = [...new Set(rows.filter(x => x.ok).map(x => x.soaSerial))];
  return {servers: rows, serialMatch: serials.length <= 1, serials, allAnswered: rows.every(x => x.ok)};
}

/* ---------------- TCP ---------------- */
function tcpPing(host, port, timeout = 5000, family) {
  return new Promise(resolve => {
    const t0 = now(); let done = false;
    const s = net.connect({host, port, timeout, family});
    const fin = res => { if (!done) { done = true; try{s.destroy();}catch(_){} resolve(res); } };
    s.once('connect', () => fin({ok:true, ms:msRound(now()-t0), remoteAddress:s.remoteAddress, remotePort:s.remotePort, localAddress:s.localAddress}));
    s.once('timeout', () => fin({ok:false, ms:msRound(now()-t0), code:'TIMEOUT', error:'timeout', status:'filtered'}));
    s.once('error', e => fin({ok:false, ms:msRound(now()-t0), code:e.code, error:e.message, status:classifyErr(e)}));
  });
}

/* ---------------- TLS cert ---------------- */
function tlsFromSocket(sock, hostname) {
  if (!sock || typeof sock.getPeerCertificate !== 'function') return null;
  let cert; try { cert = sock.getPeerCertificate(true); } catch (_) { return null; }
  if (!cert || !cert.subject) return null;
  let depth = 1, cur = cert, seen = new Set();
  while (cur && cur.issuerCertificate && !seen.has(cur.fingerprint256) && depth < 10) {
    seen.add(cur.fingerprint256); cur = cur.issuerCertificate; depth++;
    if (cur === cert) break;
  }
  const san = String(cert.subjectaltname || '').split(/,\s*/).filter(Boolean)
    .map(x => x.replace(/^(DNS|IP Address):/, ''));
  const cn = cert.subject.CN || '';
  const days = Math.floor((Date.parse(cert.valid_to) - Date.now()) / 864e5);
  const hostOk = san.length ? san.some(s => s === hostname || (s.startsWith('*.') && hostname.endsWith(s.slice(1)) && hostname.split('.').length === s.split('.').length))
                            : cn === hostname;
  const selfSigned = !cert.issuerCertificate || JSON.stringify(cert.issuer) === JSON.stringify(cert.subject);
  const issues = [];
  if (days < 0) issues.push('expired');
  else if (days < 14) issues.push(`expiry ${days} hari lagi`);
  if (!cert.subjectaltname && !cn) issues.push('tanpa CN/SAN');
  if (!hostOk) issues.push('hostname tidak cocok dengan sertifikat');
  if (selfSigned) issues.push('self-signed');
  if (!sock.authorized) issues.push('chain tidak terpercaya: ' + (sock.authorizationError || ''));
  let grade = 'A+';
  if (days < 0 || !sock.authorized) grade = 'F';
  else if (days < 7) grade = 'D'; else if (days < 14) grade = 'C'; else if (days < 30) grade = 'B'; else if (days < 90) grade = 'A';
  if (!hostOk || selfSigned) grade = grade === 'A+' ? 'B' : grade;
  return {grade, authorized: !!sock.authorized, authorizationError: sock.authorizationError || null,
    protocol: sock.getProtocol(), cipher: sock.getCipher() ? `${sock.getCipher().name} ${sock.getCipher().bits||''}`.trim() : null,
    subject: cert.subject, cn, issuer: cert.issuer, san, validFrom: cert.valid_from, validTo: cert.valid_to,
    daysRemaining: days, hostOk, selfSigned, chainDepth: depth, fingerprint256: cert.fingerprint256, issues};
}

/* ---------------- HTTP with phase timings ---------------- */
function httpOnce(urlStr, timeout, redirectsLeft, chain, tStart) {
  return new Promise(resolve => {
    let u; try { u = new URL(urlStr); } catch (e) { return resolve({error:e.message, chain}); }
    const lib = u.protocol === 'https:' ? https : http;
    const marks = {start: tStart || now()};
    let tls = null, sockRef = null;
    const req = lib.request(u, {method:'GET', headers:{'user-agent':UA, accept:'*/*'}, servername: net.isIP(u.hostname) ? undefined : u.hostname}, res => {
      marks.firstByte = now();
      sockRef = res.socket || sockRef;
      if (u.protocol === 'https:') tls = tlsFromSocket(sockRef, u.hostname);
      const loc = res.headers.location;
      const isRedir = [301,302,303,307,308].includes(res.statusCode) && loc;
      let bytes = 0, head = '';
      res.on('data', c => { bytes += c.length; if (head.length < 65536) head += c.toString('utf8', 0, 65536 - head.length).slice(0, Math.max(0, 65536-head.length)); });
      res.on('end', async () => {
        marks.end = now();
        if (isRedir && redirectsLeft > 0) {
          const next = new URL(loc, u).toString();
          chain.push({url:urlStr, status:res.statusCode, location:loc});
          const r = await httpOnce(next, timeout, redirectsLeft - 1, chain, marks.start);
          if (!r.tls && tls) r.tls = tls;
          r.chain = chain; return resolve(r);
        }
        const titleM = head.match(/<title[^>]*>([^<]*)<\/title>/i);
        resolve({url:urlStr, status:res.statusCode, statusMessage:res.statusMessage, headers:res.headers, chain,
          bodyBytes:bytes, title:titleM ? titleM[1].trim().slice(0,200) : null, tls,
          remoteAddress: sockRef && sockRef.remoteAddress, remotePort: sockRef && sockRef.remotePort,
          localAddress: sockRef && sockRef.localAddress,
          redirSkipped: isRedir ? loc : undefined,
          timings:{dns: marks.lookup?msRound(marks.lookup-marks.start):null,
                   tcp: marks.connect?msRound(marks.connect-marks.start):null,
                   tls: marks.secure?msRound(marks.secure-marks.start):null,
                   ttfb: msRound(marks.firstByte-marks.start), total: msRound(marks.end-marks.start)},
          marks});
      });
      res.on('error', e => resolve({error:e.code||e.message, chain, timings:{total:msRound(now()-marks.start)}}));
    });
    req.on('socket', s => {
      s.once('lookup', () => { if (!marks.lookup) marks.lookup = now(); });
      s.once('connect', () => { marks.connect = now(); });
      s.once('secureConnect', () => { marks.secure = now(); });
    });
    req.setTimeout(timeout, () => req.destroy(Object.assign(new Error('timeout'), {code:'TIMEOUT'})));
    req.on('error', e => resolve({error:e.code||e.message, code:e.code, status:classifyErr(e), chain,
      timings:{total:msRound(now()-marks.start)}}));
    req.end();
  });
}

/* ---------------- RDAP / domain ---------------- */
let _rdapBootstrap = null;
async function rdapUrls(domain) {
  const urls = [];
  try {
    if (!_rdapBootstrap) {
      const r = await fetch('https://data.iana.org/rdap/dns.json', {signal:AbortSignal.timeout(8000), headers:{'user-agent':UA}});
      if (r.ok) _rdapBootstrap = await r.json();
    }
    const tld = domain.split('.').pop().toLowerCase();
    for (const [ids, bases] of ((_rdapBootstrap && _rdapBootstrap.services) || [])) {
      if ((ids||[]).some(x => String(x).toLowerCase() === tld))
        for (const b of bases) urls.push(String(b).replace(/\/?$/, '/') + 'domain/' + encodeURIComponent(domain));
    }
  } catch (_) {}
  urls.push(`https://rdap.org/domain/${encodeURIComponent(domain)}`);
  return [...new Set(urls)];
}
async function rdap(targetHost) {
  const domain = registrableDomain(targetHost);
  if (!domain) return null;
  let lastErr = 'tidak ada server RDAP yang merespons';
  for (const url of await rdapUrls(domain)) {
    let r;
    try {
      r = await fetch(url, {headers:{accept:'application/rdap+json', 'user-agent':UA}, signal: AbortSignal.timeout(8000), redirect:'follow'});
    } catch (e) { lastErr = e.code || e.message; continue; }
    if (!r.ok) { lastErr = `RDAP HTTP ${r.status} (${url})`; continue; }
    const j = await r.json();
    const events = Object.fromEntries((j.events||[]).map(e => [e.eventAction, e.eventDate]));
    let registrar = null;
    for (const e of (j.entities||[])) if ((e.roles||[]).includes('registrar')) {
      const v = (((e.vcardArray||[])[1])||[]).find(x => x[0] === 'fn'); registrar = v ? v[3] : null; break;
    }
    const exp = events.expiration ? Math.floor((Date.parse(events.expiration)-Date.now())/864e5) : null;
    return {domain, ldhName:j.ldhName, status:j.status||[], events, expiryDays:exp,
      registrar, nameservers:(j.nameservers||[]).map(n=>n.ldhName).filter(Boolean),
      dnssecDelegationSigned: !!(j.secureDNS && j.secureDNS.delegationSigned),
      secureDNS: j.secureDNS || null, source:url};
  }
  return {domain, error:lastErr};
}
async function publicIp() {
  for (const u of ['https://api.ipify.org','https://ifconfig.me/ip']) {
    try { const r = await fetch(u, {signal:AbortSignal.timeout(4000), headers:{'user-agent':UA}});
      if (r.ok) { const t = (await r.text()).trim(); if (t) return t; } } catch (_) {}
  }
  return null;
}

/* ---------------- core check ---------------- */
async function checkTarget(input, opts = {}) {
  const o = Object.assign({count:4, timeout:8000, doRdap:true, doAuth:true, doMyIp:false, follow:true}, opts);
  const t = parseTarget(input, o.port);
  const started = now();
  const dnsP = dnsAll(t.hostname, Math.min(5000, o.timeout));
  const dnsRes = await dnsP;
  const candidates = [...(dnsRes.A||[]), ...(dnsRes.AAAA||[])];
  const pingHost = candidates[0] || t.hostname;
  const family = candidates[0] ? (net.isIP(candidates[0]) === 6 ? 6 : 4) : undefined;

  const wrap = async () => {
    const runs = [];
    const n = Math.max(0, Math.min(20, o.count|0));
    for (let i = 0; i < n; i++) runs.push(await tcpPing(pingHost, t.port, Math.min(o.timeout,5000), family));
    const ok = runs.filter(r => r.ok);
    const st = stats(ok.map(r => r.ms));
    const portStatus = ok.length ? 'open' : (runs[0] ? runs[0].status : 'unknown');
    return {host:t.hostname, port:t.port, ip:candidates[0]||null, family:family||null, runs, stats:st,
            loss: n ? Math.round((n-ok.length)/n*100) : null, portStatus, service:SERVICE[t.port]||''};
  };
  const jobs = [wrap()];
  if (t.doHttp) jobs.push(httpOnce(`${t.scheme}://${t.hostname.includes(':') && !t.hostname.startsWith('[') ? '['+t.hostname+']' : t.hostname}:${t.port}${t.path}`,
                                     o.timeout, o.follow ? 5 : 0, [], started)
                          .then(r => { delete r.marks; return r; }));
  if (o.doAuth && dnsRes.NS) jobs.push(authoritative(registrableDomain(t.hostname)||t.hostname, dnsRes.NS).catch(e=>({error:e.message})));
  if (o.doRdap) jobs.push(rdap(t.hostname));
  if (o.doMyIp) jobs.push(publicIp());
  const settled = await Promise.allSettled(jobs);
  const vals = settled.map(s => s.status === 'fulfilled' ? s.value : {error: String(s.reason && s.reason.message || s.reason)});
  let idx = 0; const tcp = vals[idx++];
  const httpRes = t.doHttp ? vals[idx++] : null;
  const auth = (o.doAuth && dnsRes.NS) ? vals[idx++] : null;
  const domain = o.doRdap ? vals[idx++] : null;
  const myIp = o.doMyIp ? vals[idx++] : null;
  const tls = httpRes && httpRes.tls ? httpRes.tls : null;
  const up = httpRes ? !httpRes.error : tcp.portStatus === 'open';
  const statusLabel = httpRes && !httpRes.error ? `${httpRes.status} RESPONDED`
                    : up ? `OPEN ${t.port}` : (tcp.portStatus || 'DOWN').toUpperCase();
  return {tool:'pingy-lite', version:VERSION, target:input, parsed:t, checkedAt:new Date().toISOString(),
    checker:{hostname:os.hostname(), platform:process.platform, arch:os.arch(), node:process.version, pid:process.pid, uptimeSec:Math.round(process.uptime()), memoryMB:Math.round(process.memoryUsage().rss/1048576)},
    dns:dnsRes, authoritative:auth, tcp, http:httpRes ? {...httpRes, tls:undefined} : null, tls, domain,
    myIp: o.doMyIp ? myIp : undefined,
    summary:{up, statusLabel, totalMs:msRound(now()-started)}};
}

/* ---------------- port scan ---------------- */
async function scanPorts(host, ports, timeout = 3000) {
  const dnsRes = await dnsAll(host, 4000);
  const cand = [...(dnsRes.A||[]), ...(dnsRes.AAAA||[])];
  const ip = cand[0] || host, family = cand[0] ? (net.isIP(cand[0])===6?6:4) : undefined;
  const list = [...new Set((ports && ports.length ? ports : COMMON_PORTS).map(Number).filter(p=>p>=1&&p<=65535))].sort((a,b)=>a-b);
  const results = new Array(list.length); let next = 0;
  async function worker() {
    while (next < list.length) {
      const i = next++, p = list[i];
      const r = await tcpPing(ip, p, timeout, family);
      results[i] = {port:p, service:SERVICE[p]||'', status:r.ok?'open':r.status, ms:r.ms, code:r.code||null};
    }
  }
  await Promise.all(Array.from({length:Math.min(8, list.length)}, worker));
  return {host, ip:cand[0]||null, timeout, results,
          summary:{open:results.filter(r=>r.status==='open').map(r=>r.port),
                   closed:results.filter(r=>r.status==='closed').length,
                   filtered:results.filter(r=>r.status==='filtered').length}};
}

/* ---------------- CLI rendering ---------------- */
const fmtMs = v => v == null ? '-' : `${v} ms`;
function bar(v, max) { if (!v) return ''; const n = Math.max(1, Math.round(v/Math.max(1,max)*24)); return ' ' + '#'.repeat(Math.min(32,n)); }
function printReport(r) {
  const L = [];
  L.push(`Pingy Lite ${VERSION} — report dari ${r.checker.hostname} (${r.checker.platform}/${r.checker.node})`);
  L.push(`Target    : ${r.target}`);
  L.push(`Waktu     : ${r.checkedAt}`);
  if (r.myIp) L.push(`Exit IP   : ${r.myIp}`);
  L.push(`Status    : [${r.summary.up?'OK':'FAIL'}] ${r.summary.statusLabel}  (total ${fmtMs(r.summary.totalMs)})`);
  L.push('');
  L.push('== DNS ==');
  const d = r.dns || {};
  const line = (k,v) => L.push(`  ${k.padEnd(8)}: ${Array.isArray(v)?(v.length?v.join(', '):'(kosong)'):v==null?'(tidak ada)':v}`);
  if (d._ip) L.push('  (target adalah IP literal)');
  else { line('A',d.A); line('AAAA',d.AAAA); line('CNAME',d.CNAME); line('NS',d.NS); line('MX',(d.MX||[]).map(m=>`${m.priority} ${m.exchange||'(null MX)'}`)); line('TXT',d.TXT);
         if (d.SOA) L.push(`  SOA     : ${d.SOA.primary} serial=${d.SOA.serial} refresh=${d.SOA.refresh} retry=${d.SOA.retry} expire=${d.SOA.expire}`); line('CAA',d.CAA); }
  if (d._errors) L.push(`  errors  : ${JSON.stringify(d._errors)}`);
  if (r.authoritative && !r.authoritative.error) {
    L.push('', '== DNS authoritative (tanya langsung ke tiap NS) ==');
    for (const s of r.authoritative.servers)
      L.push(`  [${s.ok?'OK':'FAIL'}] ${s.ns} (${s.ip||'-'}) ${s.ok?`serial=${s.soaSerial} A=${s.answerA}`:s.error} ${fmtMs(s.ms)}`);
    L.push(`  Serial semua NS sama? ${r.authoritative.serialMatch?'[OK] ya':'[WARN] TIDAK — ada NS tertinggal'}`);
  }
  L.push('', `== TCP ${r.tcp.host}:${r.tcp.port}${r.tcp.service?' ('+r.tcp.service+')':''} ==`);
  L.push(`  IP tujuan : ${r.tcp.ip||'(dns gagal)'}  Port: [${r.tcp.portStatus}] ${r.tcp.portStatus==='open'?'terbuka (SYN-ACK diterima)':r.tcp.portStatus==='closed'?'tertutup (RST / connection refused)':r.tcp.portStatus==='filtered'?'filtered (timeout — diblokir firewall di salah satu sisi, atau server drop)':r.tcp.portStatus}`);
  if (r.tcp.runs.length) {
    L.push(`  Runs      : ${r.tcp.runs.map(x=>x.ok?fmtMs(x.ms):(x.code||'fail')).join(', ')}`);
    if (r.tcp.stats.count) L.push(`  TCP ping  : count=${r.tcp.stats.count} loss=${r.tcp.loss}% min=${fmtMs(r.tcp.stats.min)} avg=${fmtMs(r.tcp.stats.avg)} p50=${fmtMs(r.tcp.stats.p50)} p95=${fmtMs(r.tcp.stats.p95)} max=${fmtMs(r.tcp.stats.max)}`);
  }
  if (r.http && !r.http.error) {
    const h = r.http, t = h.timings || {};
    L.push('', '== HTTP ==');
    L.push(`  ${h.url}`);
    L.push(`  Status    : ${h.status} ${h.statusMessage||''}  ${h.bodyBytes} bytes  title=${h.title?JSON.stringify(h.title):'(tidak ada)'}`);
    L.push(`  Remote    : ${h.remoteAddress}:${h.remotePort}  via ${h.localAddress}`);
    if (h.chain && h.chain.length) L.push(`  Redirects : ${h.chain.map(c=>`${c.status} ${c.url} -> ${c.location}`).join(' | ')}`);
    if (h.redirSkipped) L.push(`  Redirect  : -> ${h.redirSkipped} (--no-follow)`);
    L.push('  Timings:');
    const rows = [['DNS lookup',t.dns],['TCP connect',t.tcp],['TLS handshake',t.tls],['TTFB',t.ttfb],['Total',t.total]];
    const mx = Math.max(1,...rows.map(x=>x[1]||0));
    for (const [k,v] of rows) if (v!=null) L.push(`    ${k.padEnd(14)} ${String(v).padStart(6)} ms${bar(v,mx)}`);
    for (const k of ['server','content-type','set-cookie','strict-transport-security']) if (h.headers[k]) L.push(`  ${k}: ${k==='set-cookie'?'(diset)':h.headers[k]}`);
  } else if (r.http && r.http.error) {
    L.push('', '== HTTP ==', `  [FAIL] ${r.http.error} (${r.http.status||''})`);
  }
  if (r.tls) {
    const c = r.tls;
    L.push('', `== SSL/TLS  grade ${c.grade} ==`);
    L.push(`  Subject   : CN=${c.cn||'-'}  SAN=${c.san.join(', ')||'-'}`);
    L.push(`  Issuer    : ${c.issuer.O||''} ${c.issuer.CN||''}`.trimEnd());
    L.push(`  Berlaku   : ${c.validFrom} s/d ${c.validTo}  (sisa ${c.daysRemaining} hari)`);
    L.push(`  Protokol  : ${c.protocol}  cipher=${c.cipher||'-'}  chainDepth=${c.chainDepth}  authorized=${c.authorized}`);
    L.push(`  Hostname cocok: ${c.hostOk?'[OK]':'[FAIL]'}   Self-signed: ${c.selfSigned?'ya':'tidak'}`);
    if (c.issues.length) L.push(`  Catatan   : ${c.issues.join('; ')}`);
    L.push(`  SHA256    : ${c.fingerprint256}`);
  }
  if (r.domain) {
    L.push('', '== Domain (RDAP) ==');
    if (r.domain.error) L.push(`  ${r.domain.error}`);
    else {
      L.push(`  Domain    : ${r.domain.domain}  registrar=${r.domain.registrar||'-'}`);
      L.push(`  Status    : ${(r.domain.status||[]).join(', ')||'-'}`);
      L.push(`  Terdaftar : ${r.domain.events.registration||'-'}  Kedaluwarsa: ${r.domain.events.expiration||'-'} (sisa ${r.domain.expiryDays==null?'-':r.domain.expiryDays+' hari'})`);
      L.push(`  DNSSEC    : delegationSigned=${r.domain.dnssecDelegationSigned}`);
    }
  }
  console.log(L.join('\n'));
}
function printScan(s) {
  console.log(`Scan ${s.host} (${s.ip||'?'}) timeout=${s.timeout}ms`);
  for (const r of s.results) console.log(`  ${String(r.port).padStart(5)} ${(r.service||'').padEnd(16)} [${r.status.padEnd(12)}] ${r.ms} ms${r.code&&r.status!=='open'?' ('+r.code+')':''}`);
  console.log(`Open: ${s.summary.open.join(', ')||'(tidak ada)'} | closed=${s.summary.closed} filtered=${s.summary.filtered}`);
}

/* ---------------- web UI ---------------- */
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const PAGE = `<!doctype html><html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Pingy Lite</title><style>
body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;margin:0;background:#f4f6f8;color:#17212b}
header{background:#0f2040;color:#fff;padding:22px 16px}header h1{margin:0;font-size:22px}header p{margin:6px 0 0;opacity:.8;font-size:13px}
main{max-width:960px;margin:16px auto;padding:0 12px 40px}
form{display:flex;gap:8px;flex-wrap:wrap;background:#fff;padding:14px;border-radius:10px;box-shadow:0 1px 4px #0002}
input[type=text]{flex:1;min-width:220px;padding:10px;border:1px solid #cbd5e1;border-radius:8px;font-size:15px}
button{background:#2563eb;color:#fff;border:0;padding:10px 18px;border-radius:8px;cursor:pointer;font-size:15px}
.card{background:#fff;border-radius:10px;padding:16px;margin-top:14px;box-shadow:0 1px 4px #0002}
.card h2{margin:0 0 10px;font-size:16px}.ok{color:#15803d}.fail{color:#b91c1c}.warn{color:#b45309}
table{border-collapse:collapse;width:100%;font-size:13px}td,th{border-bottom:1px solid #e5e7eb;padding:5px 7px;text-align:left;vertical-align:top}
code,.mono{font-family:ui-monospace,monospace;font-size:12px;word-break:break-all}
.bar{height:10px;background:#2563eb;border-radius:3px;min-width:2px}
.badge{display:inline-block;padding:2px 9px;border-radius:99px;background:#e0e7ff;font-size:12px}
pre{white-space:pre-wrap;font-size:12px}
*{box-sizing:border-box}
.card{overflow-x:auto}
@media (max-width:640px){
header{padding:16px 12px}header h1{font-size:18px}
main{margin:10px auto;padding:0 8px 32px}
form{flex-direction:column}input[type=text]{min-width:0;width:100%}
#b{width:100%}
.card{padding:12px}
td,th{padding:4px 5px;font-size:12px}
}
</style></head><body>
<header><h1>Pingy Lite</h1><p>Cek website dari lokasi server ini: DNS &middot; TCP ping &middot; HTTP timing &middot; SSL &middot; domain. <span id="who"></span> <form method="post" action="./logout" style="display:inline;background:none;box-shadow:none;padding:0;margin-left:8px"><button type="submit" style="background:#1d4ed8;padding:4px 10px;font-size:12px">Logout</button></form></p></header>
<main>
<form id="f"><input type="text" id="t" placeholder="example.com, https://example.com, host:22" value="example.com" required>
<button type="submit" id="b">Check now</button></form>
<div class="card"><h2>Sistem</h2><div id="sysinfo" style="white-space:pre-line;font-size:13px">memuat…</div></div>
<div class="card"><h2>Cara pakai</h2><p style="font-size:13px;line-height:1.6;margin:0">Isi target lalu <b>Check now</b>: domain/URL (<code>example.com</code>, <code>https://example.com</code>) untuk report lengkap DNS–HTTP–SSL–domain, atau <code>host:port</code> (<code>1.1.1.1:443</code>, <code>myserver:22</code>) untuk cek satu port TCP. Status port: <b>open</b> = handshake sukses, <b>closed</b> = ditolak (RST), <b>filtered</b> = timeout (firewall di salah satu sisi). <a href="./help">Panduan lengkap &amp; API →</a></p></div>
<div class="card"><h2>Rute tersedia</h2><table>
<tr><td style="width:230px"><a href="./">./</a></td><td>Halaman utama: form cek + info sistem (login diperlukan bila token aktif)</td></tr>
<tr><td><a href="./help">./help</a></td><td>Panduan cara pakai (publik)</td></tr>
<tr><td><a href="./login">./login</a></td><td>Login gate (password = token server)</td></tr>
<tr><td><code>POST ./logout</code></td><td>Keluar sesi</td></tr>
<tr><td><a href="./healthz">./healthz</a></td><td>Status proses + info sistem</td></tr>
<tr><td><code>GET ./api/check?target=example.com</code></td><td>Report lengkap JSON</td></tr>
<tr><td><code>GET ./api/tcping?host=1.1.1.1&amp;port=443</code></td><td>TCP ping JSON</td></tr>
<tr><td><code>GET ./api/scan?host=1.1.1.1&amp;ports=22,443</code></td><td>Scan port JSON</td></tr>
</table><p style="font-size:12px;color:#64748b">Semua path relatif terhadap halaman ini — di publish lewat front-proxy semuanya berada di bawah <code>/pingy/</code>. API menerima cookie sesi login atau header <code>x-pingy-token</code>.</p></div>
<div id="out"><p style="color:#64748b">Masukkan target lalu tekan Check now. Contoh port TCP mentah: <code>1.1.1.1:443</code></p></div>
</main><script>
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const row=(k,v)=>'<tr><td style="width:170px;color:#64748b">'+esc(k)+'</td><td>'+v+'</td></tr>';
async function run(e){e.preventDefault();const out=document.getElementById('out'),btn=document.getElementById('b');
btn.disabled=true;out.innerHTML='<p>Checking…</p>';
try{const _base=(location.pathname.endsWith('/')?location.pathname:location.pathname+'/');const r=await (await fetch(_base+'api/check?target='+encodeURIComponent(document.getElementById('t').value))).json();
if(r.error)throw new Error(r.error);
let h='<div class="card"><h2>'+(r.summary.up?'<span class="ok">● UP</span>':'<span class="fail">● DOWN</span>')+' '+esc(r.summary.statusLabel)+' <span class="badge">'+esc(r.target)+'</span></h2><table>';
h+=row('Total',r.summary.totalMs+' ms')+row('Diperiksa dari',esc(r.checker.hostname)+' · '+esc(r.checkedAt))+row('Exit IP server',esc(r.myIp||'-'))+'</table></div>';
const d=r.dns||{};h+='<div class="card"><h2>DNS</h2><table>'+row('A',esc((d.A||[]).join(', ')))+row('AAAA',esc((d.AAAA||[]).join(', ')))+row('CNAME',esc(d.CNAME))+row('NS',esc((d.NS||[]).join(', ')))+row('MX',esc((d.MX||[]).map(m=>m.priority+' '+(m.exchange||'(null MX)')).join(', '))) ;
if(d.TXT&&d.TXT.length)h+=row('TXT',esc(d.TXT.join(' | ')).slice(0,600));
if(d.SOA)h+=row('SOA serial',esc(d.SOA.serial));h+='</table>';
if(r.authoritative&&r.authoritative.servers){h+='<h3>Authoritative</h3><table>'+r.authoritative.servers.map(s=>'<tr><td>'+(s.ok?'<span class="ok">OK</span>':'<span class="fail">FAIL</span>')+'</td><td>'+esc(s.ns)+'</td><td class="mono">'+esc(s.ip||'-')+'</td><td>'+esc(s.ok?('serial '+s.soaSerial):s.error)+'</td><td>'+esc(s.ms)+' ms</td></tr>').join('')+'</table><p>Serial sama semua: <b>'+r.authoritative.serialMatch+'</b></p>';}
h+='</div>';
const tcp=r.tcp;h+='<div class="card"><h2>TCP '+esc(tcp.host)+':'+tcp.port+' <span class="badge">'+esc(tcp.portStatus)+'</span></h2><table>'+row('IP tujuan',esc(tcp.ip||'-'))+row('Runs',esc(tcp.runs.map(x=>x.ok?x.ms+'ms':(x.code||'fail')).join(', ')))+row('Stats','loss '+esc(tcp.loss)+'% · min '+esc(tcp.stats.min)+' · avg '+esc(tcp.stats.avg)+' · p50 '+esc(tcp.stats.p50)+' · p95 '+esc(tcp.stats.p95)+' · max '+esc(tcp.stats.max))+'</table><p style="font-size:12px;color:#64748b">open=SYN-ACK diterima · closed=RST/refused · filtered=timeout (firewall)</p></div>';
if(r.http){const hh=r.http,t=hh.timings||{};h+='<div class="card"><h2>HTTP '+(hh.error?'<span class="fail">'+esc(hh.error)+'</span>':'<span class="ok">'+hh.status+'</span>')+'</h2>';
if(!hh.error){const rows=[['DNS',t.dns],['TCP',t.tcp],['TLS',t.tls],['TTFB',t.ttfb],['Total',t.total]].filter(x=>x[1]!=null);const mx=Math.max(1,...rows.map(x=>x[1]));
h+='<table>'+row('URL',esc(hh.url))+row('Title',esc(hh.title||'-'))+row('Bytes',hh.bodyBytes)+rows.map(x=>'<tr><td style="width:170px;color:#64748b">'+x[0]+'</td><td style="width:60px">'+x[1]+' ms</td><td><div class="bar" style="width:'+Math.max(1,x[1]/mx*100)+'%"></div></td></tr>').join('')+'</table>';}
h+='</div>';}
if(r.tls){const c=r.tls;h+='<div class="card"><h2>SSL grade '+c.grade+'</h2><table>'+row('Subject','CN='+esc(c.cn)+' SAN='+esc(c.san.join(', ')))+row('Issuer',esc(c.issuer.O||'')+' '+esc(c.issuer.CN||''))+row('Berlaku',esc(c.validFrom)+' s/d '+esc(c.validTo)+' (sisa '+c.daysRemaining+' hari)')+row('Protokol',esc(c.protocol)+' · '+esc(c.cipher||''))+row('Host cocok',String(c.hostOk))+row('Masalah',esc(c.issues.join('; ')||'(tidak ada)'))+'</table></div>';}
if(r.domain&&!r.domain.error){const dm=r.domain;h+='<div class="card"><h2>Domain</h2><table>'+row('Registrar',esc(dm.registrar||'-'))+row('Kedaluwarsa',esc(dm.events.expiration||'-')+' (sisa '+esc(dm.expiryDays)+' hari)')+row('Status',esc((dm.status||[]).join(', ')))+'</table></div>';}
h+='<div class="card"><h2>JSON</h2><pre>'+esc(JSON.stringify(r,null,2)).slice(0,12000)+'</pre></div>';
out.innerHTML=h;}catch(err){out.innerHTML='<div class="card"><span class="fail">'+esc(err.message)+'</span></div>';}
btn.disabled=false;}
document.getElementById('f').addEventListener('submit',run);
fetch((location.pathname.endsWith('/')?location.pathname:location.pathname+'/')+'healthz').then(r=>r.json()).then(j=>{document.getElementById('who').textContent='Checker: '+j.hostname+' · v'+j.version;const el=document.getElementById('sysinfo');if(el){const up=j.uptime||0;const fmt=s=>Math.floor(s/86400)+' hari '+Math.floor(s%86400/3600)+' jam '+Math.floor(s%3600/60)+' menit';el.textContent=['Host: '+j.hostname,'Platform: '+j.platform+'/'+j.arch+' · Node '+j.node+' · Pingy Lite v'+j.version,'Uptime proses: '+fmt(up)+' ('+up+' dtk) · PID '+j.pid,'Mulai: '+(j.startedAt||'-'),'Memori: RSS '+(j.memory?j.memory.rssMB:'-')+' MB · heap terpakai '+(j.memory?j.memory.heapUsedMB:'-')+' MB'].join(String.fromCharCode(10));}}).catch(()=>{});
</script></body></html>`;

const HELP_PAGE = `<!doctype html><html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Pingy Lite — Cara Pakai</title><style>
body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;margin:0;background:#f4f6f8;color:#17212b}
main{max-width:860px;margin:20px auto;padding:0 12px 40px}
.card{background:#fff;border-radius:10px;padding:18px;margin-top:14px;box-shadow:0 1px 4px #0002}
h1{font-size:22px;margin:0}h2{font-size:16px;margin:0 0 8px}
p,li{font-size:14px;line-height:1.65}code{background:#eef2f7;padding:1px 5px;border-radius:4px;font-size:12px}
table{border-collapse:collapse;width:100%;font-size:13px}td,th{border-bottom:1px solid #e5e7eb;padding:5px 7px;text-align:left;vertical-align:top}
a{color:#2563eb}
</style></head><body><main>
<h1>Pingy Lite — Cara Pakai</h1>
<div class="card"><h2>1. Cek lengkap sebuah website</h2>
<p>Di halaman utama, isi domain atau URL (contoh <code>example.com</code> atau <code>https://example.com/path</code>) lalu tekan <b>Check now</b>. Hasilnya: DNS (A/AAAA/CNAME/NS/MX/TXT/SOA/CAA), perbandingan jawaban tiap nameserver authoritative, TCP ping ke port tujuan, timing HTTP bertahap (DNS → TCP → TLS → TTFB → total), status/redirect/title, nilai sertifikat SSL/TLS, dan info domain/RDAP (registrar, masa berlaku, status lock, DNSSEC).</p></div>
<div class="card"><h2>2. Cek satu port TCP</h2>
<p>Tulis <code>host:port</code> — contoh <code>1.1.1.1:443</code>, <code>myserver.example.com:22</code>, <code>203.0.113.10:3306</code>. Pingy membuka koneksi TCP sungguhan ke port itu:</p>
<table>
<tr><td><b>open</b></td><td>Handshake selesai — ada service yang mendengarkan dan firewall mengizinkan.</td></tr>
<tr><td><b>closed</b></td><td>Server menjawab RST (<code>ECONNREFUSED</code>) — host terjangkau, port tidak ada yang listen.</td></tr>
<tr><td><b>filtered</b></td><td>Timeout — SYN tidak dibalas. Bisa firewall egress di server Pingy ini, firewall server tujuan, atau server tujuan men-drop paket. Bukan berarti service-nya pasti mati.</td></tr>
<tr><td><b>unreachable / dns-error</b></td><td>Routing/DNS bermasalah dari lokasi ini.</td></tr>
</table>
<p>Hasil TCP ping ditampilkan sebagai run per percobaan plus statistik min/avg/p50/p95/max dan loss. Port umum yang bisa langsung dipakai: 22 SSH, 25/587 SMTP, 53 DNS, 80 HTTP, 443 HTTPS, 3306 MySQL, 5432 PostgreSQL, 6379 Redis, 3389 RDP.</p></div>
<div class="card"><h2>3. Login &amp; keamanan</h2>
<p>Server web ini dilindungi <b>login gate</b>: buka halaman utama, kamu diarahkan ke <code>/login</code>; masukkan password (token server, <code>PINGY_TOKEN</code>), lalu simpan sesi lewat cookie HttpOnly. Token <b>tidak</b> ditaruh di URL — <code>?token=</code> tidak didukung. Untuk aplikasi/klien API, kirim token lewat header <code>x-pingy-token: &lt;token&gt;</code>. Tombol <b>Logout</b> di halaman utama menghapus sesi. Kartu <b>Sistem</b> di halaman utama menunjukkan host checker, versi, uptime proses, PID, dan memori proses Pingy yang sedang berjalan.</p></div>
<div class="card"><h2>4. API</h2>
<table>
<tr><th>Endpoint</th><th>Keterangan</th></tr>
<tr><td><code>GET /api/check?target=example.com&amp;port=443&amp;count=4</code></td><td>Report lengkap JSON (DNS, TCP, HTTP, TLS, domain). <code>port</code> opsional, <code>count</code> = jumlah TCP ping (1–10).</td></tr>
<tr><td><code>GET /api/tcping?host=1.1.1.1&amp;port=443&amp;count=5</code></td><td>TCP ping saja ke satu port.</td></tr>
<tr><td><code>GET /api/scan?host=1.1.1.1&amp;ports=22,443,8080</code></td><td>Scan beberapa port sekaligus (open/closed/filtered).</td></tr>
<tr><td><code>GET /healthz</code></td><td>Status proses + info sistem (tanpa login).</td></tr>
</table>
<p>Contoh:</p>
<p><code>curl -H "x-pingy-token: TOKEN" "http://localhost:3000/api/check?target=example.com"</code></p></div>
<div class="card"><h2>5. Dari terminal (CLI)</h2>
<p><code>node pingy.js example.com</code> untuk report teks, tambahkan <code>--json</code> untuk output mesin. <code>node pingy.js --scan 1.1.1.1 --ports 22,80,443</code> untuk scan port. <code>node pingy.js example.com --watch --interval 60 --webhook https://hook.example.com/x --log checks.jsonl</code> untuk monitoring berkala dengan alert POST JSON saat status berubah. Exit code: 0 = up/open, 1 = down/filtered, 2 = salah pakai.</p>
<p><a href="./">← Kembali ke halaman utama</a></p></div>
</main></body></html>`;

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}
function sessionValue(tok) {
  return crypto.createHmac('sha256', tok).update('pingy-lite-session:v1').digest('hex');
}
function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}
function loginPage(msg = '') {
  return `<!doctype html><html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Pingy Lite — Login</title><style>
body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;margin:0;background:#f4f6f8;color:#17212b}
main{max-width:420px;margin:12vh auto;padding:0 12px}
.card{background:#fff;border-radius:10px;padding:22px;box-shadow:0 1px 4px #0002}
h1{margin:0 0 14px;font-size:20px}label{font-size:13px;color:#64748b}
input[type=password]{width:100%;padding:10px;border:1px solid #cbd5e1;border-radius:8px;font-size:15px;margin-top:6px;box-sizing:border-box}
button{background:#2563eb;color:#fff;border:0;padding:10px 18px;border-radius:8px;cursor:pointer;font-size:15px;margin-top:12px;width:100%}
.err{color:#b91c1c;font-size:14px}
</style></head><body><main><div class="card"><h1>Pingy Lite — Login</h1>
${msg ? `<p class="err">${esc(msg)}</p>` : ''}
<form method="post" action="./login"><label>Password / PINGY_TOKEN<input type="password" name="password" required autofocus></label><button type="submit">Masuk</button></form>
<p style="font-size:13px;color:#64748b;margin:12px 0 0">Belum tahu cara pakai? <a href="./help">Lihat panduan</a></p>
</div></main></body></html>`;
}
function readBody(req, limit = 8192) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', c => { data += c; if (data.length > limit) { req.destroy(); reject(new Error('body too large')); } });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function parseListen(s, defPort = 3000) {
  if (!s) return {host:'127.0.0.1', port:defPort};
  if (/^\d+$/.test(s)) return {host:'127.0.0.1', port:Number(s)};
  const i = s.lastIndexOf(':');
  if (i > 0 && /^\d+$/.test(s.slice(i+1))) {
    let host = s.slice(0,i); if (host.startsWith('[')) host = host.slice(1,-1);
    return {host, port:Number(s.slice(i+1))};
  }
  return {host:s, port:defPort};
}
async function serve(opts) {
  const {host, port} = parseListen(opts.listen, 3000);
  const token = process.env.PINGY_TOKEN || '';
  const send = (res, code, body, type='application/json') => {
    const b = typeof body === 'string' ? body : JSON.stringify(body);
    res.writeHead(code, {'content-type': type + '; charset=utf-8', 'cache-control':'no-store'}); res.end(b);
  };
  const redirect = (res, loc, cookie) => {
    const h = {location: loc, 'cache-control': 'no-store'};
    if (cookie) h['set-cookie'] = cookie;
    res.writeHead(302, h); res.end('');
  };
  const sessionCookie = (req, val, maxAge) =>
    `pingy_session=${val}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${maxAge}${(req.headers['x-forwarded-proto'] === 'https' || req.socket.encrypted) ? '; Secure' : ''}`;
  const authed = (req) => {
    if (!token) return true;
    const c = parseCookies(req);
    if (c.pingy_session && safeEqual(c.pingy_session, sessionValue(token))) return true;
    return safeEqual(req.headers['x-pingy-token'] || '', token);
  };
  const loginFails = new Map();
  const loginBlocked = (req) => {
    const ip = req.socket.remoteAddress || '';
    const e = loginFails.get(ip);
    if (!e) return false;
    if (Date.now() - e.first > 60000) { loginFails.delete(ip); return false; }
    return e.count >= 5;
  };
  const loginRecord = (req, ok) => {
    const ip = req.socket.remoteAddress || '';
    if (ok) { loginFails.delete(ip); return; }
    const t = Date.now();
    const e = loginFails.get(ip);
    if (!e || t - e.first > 60000) loginFails.set(ip, {count: 1, first: t});
    else e.count++;
  };
  const server = http.createServer(async (req, res) => {
    try {
      const u = new URL(req.url, 'http://x');
      if (u.pathname === '/healthz') return send(res, 200, {ok:true, version:VERSION, hostname:os.hostname(), platform:process.platform, arch:os.arch(), node:process.version, pid:process.pid, uptime:Math.round(process.uptime()), startedAt:STARTED_AT, memory:{rssMB:Math.round(process.memoryUsage().rss/1048576), heapUsedMB:Math.round(process.memoryUsage().heapUsed/1048576), heapTotalMB:Math.round(process.memoryUsage().heapTotal/1048576)}});
      if (u.pathname === '/login') {
        if (!token) return redirect(res, './');
        if (req.method === 'POST') {
          if (loginBlocked(req)) return send(res, 429, loginPage('Terlalu banyak percobaan login. Coba lagi nanti.'), 'text/html');
          const pw = new URLSearchParams(await readBody(req)).get('password') || '';
          if (safeEqual(pw, token)) { loginRecord(req, true); return redirect(res, './', sessionCookie(req, sessionValue(token), 604800)); }
          loginRecord(req, false);
          return send(res, 401, loginPage('Password salah.'), 'text/html');
        }
        return send(res, 200, loginPage(), 'text/html');
      }
      if (u.pathname === '/logout') {
        if (req.method !== 'POST') return send(res, 405, {error: 'logout harus POST'});
        return redirect(res, './login', sessionCookie(req, '', 0));
      }
      if (u.pathname === '/help') return send(res, 200, HELP_PAGE, 'text/html');
      if (u.pathname === '/') {
        if (token && !authed(req)) return redirect(res, './login');
        return send(res, 200, PAGE, 'text/html');
      }
      if (!u.pathname.startsWith('/api/')) return send(res, 404, {error:'not found'});
      if (token && !authed(req))
        return send(res, 401, {error:'login required — buka /login atau kirim header x-pingy-token'});
      const target = u.searchParams.get('target') || u.searchParams.get('host');
      if (!target) return send(res, 400, {error:'parameter target wajib, contoh /api/check?target=example.com'});
      const count = Math.max(1, Math.min(10, Number(u.searchParams.get('count') || 4) || 4));
      if (u.pathname === '/api/check') {
        const report = await checkTarget(target, {count, timeout:8000, port:u.searchParams.get('port')||undefined, doMyIp:true});
        return send(res, 200, report);
      }
      if (u.pathname === '/api/tcping') {
        const p = Number(u.searchParams.get('port') || 443);
        const t = parseTarget(target, u.searchParams.get('port')||undefined);
        const runs = []; for (let i=0;i<count;i++) runs.push(await tcpPing(t.hostname, p, 5000));
        return send(res, 200, {host:t.hostname, port:p, runs, stats:stats(runs.filter(x=>x.ok).map(x=>x.ms))});
      }
      if (u.pathname === '/api/scan') {
        const ports = (u.searchParams.get('ports')||'').split(',').map(x=>x.trim()).filter(Boolean);
        return send(res, 200, await scanPorts(target, ports.length?ports:COMMON_PORTS, 3000));
      }
      return send(res, 404, {error:'not found'});
    } catch (e) { return send(res, 400, {error:e.message}); }
  });
  server.on('error', e => { console.error('Server error: ' + e.message); process.exit(2); });
  server.listen(port, host, () => {
    console.log(`Pingy Lite ${VERSION} listening on http://${host}:${port}`);
    console.log(token ? 'Login gate aktif (POST /login, cookie sesi). API juga menerima header x-pingy-token. ?token= tidak didukung.' : 'Tanpa token — JANGAN expose ke publik tanpa reverse-proxy/token. Default bind 127.0.0.1.');
  });
  return server;
}

/* ---------------- watch / monitor ---------------- */
async function watch(input, opts) {
  let prev = null;
  console.log(`Watch ${input} tiap ${opts.interval}s — Ctrl-C berhenti.`);
  while (!opts._stop) {
    const t0 = now();
    try {
      const r = await checkTarget(input, {count:2, timeout:8000, port:opts.port, doRdap:false, doAuth:false});
      const state = r.summary.up ? 'UP' : 'DOWN';
      console.log(`${new Date().toISOString()} ${state} ${r.summary.statusLabel} total=${r.summary.totalMs}ms tcpAvg=${r.tcp.stats.avg??'-'}ms`);
      const rec = {ts:new Date().toISOString(), target:input, state, status:r.summary.statusLabel,
                   totalMs:r.summary.totalMs, tcpAvg:r.tcp.stats.avg ?? null, httpStatus:r.http?r.http.status:null, portStatus:r.tcp.portStatus};
      if (opts.log) fs.appendFileSync(opts.log, JSON.stringify(rec)+'\n');
      const changed = prev !== null && prev !== state;
      if (opts.webhook && (changed || prev === null || opts.webhookEvery)) {
        try { await fetch(opts.webhook, {method:'POST', headers:{'content-type':'application/json','user-agent':UA},
              body:JSON.stringify({event:prev===null?'initial':(changed?'status-change':'check'), ...rec}), signal:AbortSignal.timeout(8000)});
          console.log('  webhook terkirim');
        } catch (e) { console.log('  webhook gagal: ' + (e.code||e.message)); }
      }
      prev = state;
    } catch (e) { console.log(`${new Date().toISOString()} ERROR ${e.message}`); }
    const wait = Math.max(1000, opts.interval*1000 - (now()-t0));
    await sleep(wait);
  }
}

/* ---------------- args / main ---------------- */
const HELP = `Pingy Lite ${VERSION} — report website/DNS/SSL/TCP dari satu lokasi (tempat tool ini dijalankan)

Pakai:
  node pingy.js <target>                Report lengkap (DNS, TCP ping, HTTP timing, TLS, domain)
  node pingy.js example.com --json
  node pingy.js https://example.com:8443/path
  node pingy.js 1.1.1.1:443 --count 10  TCP-only ping ke port tertentu
  node pingy.js --scan 1.1.1.1 [--ports 22,80,443,8080]
  node pingy.js --serve [--listen 127.0.0.1:3000]     Web UI + API (seperti pingy.io versi 1 lokasi)
  node pingy.js example.com --watch --interval 60 [--webhook URL] [--log checks.jsonl]

Opsi:
  --json --port N --count N --timeout MS --scan --ports a,b,c
  --no-rdap --no-authoritative --no-follow --myip
  --interval DETIK --webhook URL --webhook-every --log FILE
  --serve --listen HOST:PORT   (default 127.0.0.1:3000; env PINGY_TOKEN untuk auth)
  -h, --help

Exit code report: 0=up/open, 1=down/filtered, 2=usage error.`;
function parseArgs(argv) {
  const o = {positional:[], json:false, count:4, timeout:8000, scan:false, ports:null, watch:false,
             interval:60, webhook:null, webhookEvery:false, log:null, serve:false, listen:null,
             doRdap:true, doAuth:true, follow:true, doMyIp:false, port:null};
  for (let i=0;i<argv.length;i++) {
    const a = argv[i], nxt = () => argv[++i];
    if (a === '-h' || a === '--help') o.help = true;
    else if (a === '--json') o.json = true;
    else if (a === '--scan') o.scan = true;
    else if (a === '--watch') o.watch = true;
    else if (a === '--serve') o.serve = true;
    else if (a === '--no-rdap') o.doRdap = false;
    else if (a === '--no-authoritative') o.doAuth = false;
    else if (a === '--no-follow') o.follow = false;
    else if (a === '--myip') o.doMyIp = true;
    else if (a === '--webhook-every') o.webhookEvery = true;
    else if (a === '--port') o.port = Number(nxt());
    else if (a === '--count') o.count = Number(nxt());
    else if (a === '--timeout') o.timeout = Number(nxt());
    else if (a === '--interval') o.interval = Number(nxt());
    else if (a === '--ports') o.ports = String(nxt()).split(',').map(x=>x.trim()).filter(Boolean);
    else if (a === '--listen') o.listen = nxt();
    else if (a === '--webhook') o.webhook = nxt();
    else if (a === '--log') o.log = nxt();
    else if (a.startsWith('--')) throw new Error('opsi tidak dikenal: ' + a);
    else o.positional.push(a);
  }
  return o;
}
async function main() {
  const o = parseArgs(process.argv.slice(2));
  if (o.help) { console.log(HELP); return 0; }
  if (o.serve) { await serve(o); await new Promise(() => {}); return 0; } // tetap hidup sampai Ctrl-C
  const target = o.positional[0];
  if (!target) { console.error(HELP); return 2; }
  if (o.scan) {
    const t = parseTarget(target); // strip :port bila ada
    const r = await scanPorts(t.hostname, o.ports || COMMON_PORTS, Math.min(o.timeout||3000, 10000));
    if (o.json) console.log(JSON.stringify(r, null, 2)); else printScan(r);
    return r.summary.open.length ? 0 : 1;
  }
  if (o.watch) { process.on('SIGINT', () => { o._stop = true; console.log('\nBerhenti.'); process.exit(0); });
                await watch(target, o); return 0; }
  const report = await checkTarget(target, {count:o.count, timeout:o.timeout, port:o.port,
    doRdap:o.doRdap, doAuth:o.doAuth, follow:o.follow, doMyIp:o.doMyIp});
  if (o.json) console.log(JSON.stringify(report, null, 2)); else printReport(report);
  return report.summary.up ? 0 : 1;
}
if (require.main === module) {
  main().then(code => process.exit(code ?? 0))
        .catch(e => { console.error('Error: ' + e.message); process.exit(2); });
}
module.exports = {checkTarget, scanPorts, tcpPing, parseTarget, dnsAll};

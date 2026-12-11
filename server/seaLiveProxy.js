import http from 'node:http';
import https from 'node:https';

const SEA_ROUTE='/sea-live-stt/asr';

function wsUpstreamFromHealth(healthUrl, fallbackOrigin) {
  const raw = healthUrl || fallbackOrigin;
  const parsed = new URL(raw);
  parsed.protocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
  parsed.pathname = '/asr';
  parsed.search = '';
  parsed.hash = '';
  return parsed.href;
}

function reject(socket,status,reason,message) {
  if(socket.destroyed)return;
  const body=Buffer.from(message);
  socket.end(Buffer.concat([
    Buffer.from(`HTTP/1.1 ${status} ${reason}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n`),
    body,
  ]));
}

function livekitWsUpstream(pathname, config) {
  const base = new URL(config.livekitInternalUrl || 'ws://127.0.0.1:7880');
  base.protocol = base.protocol === 'https:' || base.protocol === 'wss:' ? 'wss:' : 'ws:';
  const suffix = pathname.replace(/^\/livekit(?=\/|$)/, '') || '/';
  const prefix = base.pathname.replace(/\/+$/, '');
  base.pathname = `${prefix}${suffix}`;
  base.search = '';
  base.hash = '';
  return base.href;
}

function resolveLiveRoute(pathname, config) {
  if (pathname === '/livekit' || pathname.startsWith('/livekit/')) {
    return {
      enabled: true,
      label: 'LiveKit RTC',
      upstreamUrl: livekitWsUpstream(pathname, config),
      requireTicket: false,
    };
  }
  if (pathname === SEA_ROUTE) {
    if (!config.seaLivePilotEnabled || !config.seaLiveSttSecret || config.seaLiveSttUrl !== SEA_ROUTE) {
      return { enabled: false, label: 'SEA Live' };
    }
    return { enabled: true, label: 'SEA Live', upstreamUrl: config.seaLiveUpstreamUrl };
  }
  if (config.liveSttUrl && pathname === config.liveSttUrl) {
    if (!config.liveSttSecret) return { enabled: false, label: 'WhisperLiveKit' };
    return { enabled: true, label: 'WhisperLiveKit', upstreamUrl: wsUpstreamFromHealth(config.liveSttHealthUrl, 'http://127.0.0.1:8003') };
  }
  if (config.qwenLiveSttUrl && pathname === config.qwenLiveSttUrl) {
    if (!config.qwenLiveSttSecret) return { enabled: false, label: 'Qwen Live' };
    return { enabled: true, label: 'Qwen Live', upstreamUrl: wsUpstreamFromHealth(config.qwenLiveHealthUrl, 'http://127.0.0.1:8008') };
  }
  if (config.qwenGgufLiveUrl && pathname === config.qwenGgufLiveUrl) {
    if (!config.qwenGgufLiveSecret) return { enabled: false, label: 'Qwen GGUF Live' };
    return { enabled: true, label: 'Qwen GGUF Live', upstreamUrl: wsUpstreamFromHealth(config.qwenGgufLiveHealthUrl, 'http://127.0.0.1:8013') };
  }
  if (config.mingLiveSttUrl && pathname === config.mingLiveSttUrl) {
    if (!config.mingLiveSttSecret) return { enabled: false, label: 'Ming Live' };
    return { enabled: true, label: 'Ming Live', upstreamUrl: wsUpstreamFromHealth(config.mingLiveHealthUrl, 'http://127.0.0.1:8011') };
  }
  return null;
}

export function attachSeaLiveProxy(server,config) {
  const onUpgrade=(request,clientSocket,clientHead)=>{
    let incoming;
    try { incoming=new URL(request.url || '/', 'http://localhost'); }
    catch { return reject(clientSocket,400,'Bad Request','Invalid WebSocket path'); }
    const route = resolveLiveRoute(incoming.pathname, config);
    if(!route)return;
    if(!route.enabled) {
      return reject(clientSocket,503,'Service Unavailable',`${route.label} is not enabled`);
    }
    if(route.requireTicket !== false && !incoming.searchParams.get('ticket')) {
      return reject(clientSocket,401,'Unauthorized',`${route.label} ticket is required`);
    }

    const target=new URL(route.upstreamUrl);
    const secure=target.protocol==='wss:';
    const transport=secure?https:http;
    const upstreamPath=`${target.pathname}${incoming.search}`;
    const forwardedHeaders={...request.headers,host:target.host,connection:'Upgrade',upgrade:'websocket'};
    if(!forwardedHeaders['x-forwarded-for']&&request.socket?.remoteAddress) {
      forwardedHeaders['x-forwarded-for']=request.socket.remoteAddress;
    }
    const proxyRequest=transport.request({
      protocol:secure?'https:':'http:',
      hostname:target.hostname,
      port:target.port || (secure?443:80),
      path:upstreamPath,
      method:'GET',
      headers:forwardedHeaders,
    });
    let upstreamSocket;
    const closeUpstream=()=>upstreamSocket?.destroy();
    clientSocket.once('close',closeUpstream);
    clientSocket.once('error',closeUpstream);
    proxyRequest.once('upgrade',(response,socket,head)=>{
      proxyRequest.setTimeout(0);
      socket.setTimeout(0);
      upstreamSocket=socket;
      if(clientSocket.destroyed)return closeUpstream();
      const lines=[`HTTP/${response.httpVersion} ${response.statusCode} ${response.statusMessage || 'Switching Protocols'}`];
      for(let i=0;i<response.rawHeaders.length;i+=2)lines.push(`${response.rawHeaders[i]}: ${response.rawHeaders[i+1]}`);
      clientSocket.write(`${lines.join('\r\n')}\r\n\r\n`);
      if(head.length)clientSocket.write(head);
      if(clientHead.length)socket.write(clientHead);
      socket.once('error',()=>clientSocket.destroy());
      clientSocket.pipe(socket).pipe(clientSocket);
    });
    proxyRequest.once('response',response=>{
      if(clientSocket.destroyed)return;
      const lines=[`HTTP/1.1 ${response.statusCode} ${response.statusMessage || 'Bad Gateway'}`];
      for(let i=0;i<response.rawHeaders.length;i+=2) {
        const name=response.rawHeaders[i];
        if(!['connection','transfer-encoding','keep-alive'].includes(name.toLowerCase()))lines.push(`${name}: ${response.rawHeaders[i+1]}`);
      }
      lines.push('Connection: close');
      clientSocket.write(`${lines.join('\r\n')}\r\n\r\n`);
      response.once('error',()=>clientSocket.destroy());
      response.pipe(clientSocket);
    });
    proxyRequest.once('error',()=>reject(clientSocket,502,'Bad Gateway',`${route.label} worker is unavailable`));
    proxyRequest.setTimeout(5000,()=>proxyRequest.destroy(new Error(`${route.label} worker connection timed out`)));
    proxyRequest.end();
  };
  server.on('upgrade',onUpgrade);
  return ()=>server.off('upgrade',onUpgrade);
}

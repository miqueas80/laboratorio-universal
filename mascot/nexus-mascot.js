/* NEXUS-X · Mascota de prueba aislada. No toca el agente, la voz ni la base de datos. */
(function(){
'use strict';
function mount(){
  if(document.getElementById('nexus-mascot-host'))return;
  var host=document.createElement('div');
  host.id='nexus-mascot-host';
  var shadow=host.attachShadow({mode:'open'});
  var link=document.createElement('link');
  link.rel='stylesheet';
  link.href='./mascot/nexus-mascot.css';
  shadow.appendChild(link);
  var wrapper=document.createElement('div');
  wrapper.innerHTML="<div class=\"nm\">\n<div class=\"nm-hello\" id=\"nm-hello\" data-show=\"false\" aria-live=\"polite\">¡Hola! Soy NEXUS 👋<br>¿Te ayudo en el laboratorio?</div>\n<section class=\"nm-panel\" id=\"nm-panel\" data-open=\"false\" aria-label=\"Asistente NEXUS\" aria-hidden=\"true\">\n  <header class=\"nm-panel-head\"><span class=\"nm-head-avatar\"><img src=\"./mascot/nexus-mascota-3d.webp\" alt=\"\"></span><span><span class=\"nm-name\">NEXUS</span><span class=\"nm-subtitle\">Tu asistente local</span></span><button class=\"nm-x\" id=\"nm-close\" type=\"button\" aria-label=\"Cerrar panel\">✕</button></header>\n  <div class=\"nm-panel-body\"><div class=\"nm-hero\" aria-hidden=\"true\"><span class=\"nm-hero-halo\"></span><img src=\"./mascot/nexus-mascota-3d.webp\" alt=\"\" width=\"184\" height=\"184\"></div><p>¡Hola! Estoy acá para ayudarte. Seguimos usando la NEXUS IA original: sin crear otro motor de voz ni reemplazar ninguna función.</p>\n  <button class=\"nm-main\" type=\"button\" data-nm-view=\"ai\">✦ Conversar con NEXUS IA</button>\n  <div class=\"nm-quick\"><button type=\"button\" data-nm-view=\"inventory\">⚗ Inventario</button><button type=\"button\" data-nm-view=\"documents\">▤ Documentos</button><button type=\"button\" data-nm-view=\"lens\">◉ NEXUS Lens</button><button type=\"button\" data-nm-view=\"ai\">✦ Agente local</button></div>\n  <small class=\"nm-foot\">Funciona sin Internet · No activa el micrófono</small></div>\n</section>\n<button class=\"nm-launcher\" id=\"nm-launcher\" type=\"button\" aria-label=\"Abrir asistente NEXUS\" aria-expanded=\"false\" aria-controls=\"nm-panel\"><img src=\"./mascot/nexus-mascota-3d.webp\" alt=\"\"><span class=\"nm-dot\" aria-hidden=\"true\"></span><span class=\"nm-label\">NEXUS</span></button>\n</div>";
  shadow.appendChild(wrapper)
  document.body.appendChild(host);
  var launcher=shadow.getElementById('nm-launcher');
  var panel=shadow.getElementById('nm-panel');
  var close=shadow.getElementById('nm-close');
  var hello=shadow.getElementById('nm-hello');
  var greetingTimeout=0;
  function hideGreeting(){window.clearTimeout(greetingTimeout);hello.dataset.show='false'}
  function togglePanel(open){
    panel.dataset.open=open?'true':'false';
    panel.setAttribute('aria-hidden',open?'false':'true');
    launcher.setAttribute('aria-expanded',open?'true':'false');
    launcher.setAttribute('aria-label',open?'Cerrar asistente NEXUS':'Abrir asistente NEXUS');
    hideGreeting();
  }
  launcher.addEventListener('click',function(){togglePanel(panel.dataset.open!=='true')});
  close.addEventListener('click',function(){togglePanel(false);launcher.focus()});
  shadow.querySelectorAll('[data-nm-view]').forEach(function(btn){
    btn.addEventListener('click',function(){
      var route=btn.getAttribute('data-nm-view');
      var nav=document.querySelector('.nav-btn[data-view="'+route+'"]');
      if(nav){nav.click();togglePanel(false)}
    });
  });
  document.addEventListener('keydown',function(event){
    if(event.key==='Escape'&&panel.dataset.open==='true'){togglePanel(false);launcher.focus()}
  });
  document.addEventListener('click',function(event){
    if(panel.dataset.open==='true'&&!event.composedPath().includes(host)){togglePanel(false)}
  });
  // La presentación ahora pertenece al splash de arranque, no al botón flotante.
}
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',mount,{once:true});
else mount();
})();
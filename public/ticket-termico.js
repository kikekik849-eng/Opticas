async function imprimirTicketTermico() {
    const area = document.getElementById('printArea');
    const imagenes = [...area.querySelectorAll('img')];
    await Promise.allSettled(imagenes.map(imagen => imagen.decode()));

    let estilo = document.getElementById('medidasTicketTermico');
    if (!estilo) {
        estilo = document.createElement('style');
        estilo.id = 'medidasTicketTermico';
        document.head.append(estilo);
    }
    area.classList.add('midiendo-ticket');
    await document.fonts.ready;
    const altoMm = Math.ceil(area.getBoundingClientRect().height * 25.4 / 96) + 2;
    area.classList.remove('midiendo-ticket');
    estilo.textContent = `@page ticket-roll { size: 80mm ${altoMm}mm; margin: 0; }`;
    window.print();
}

function formatearValorRxLab(valor) {
    const texto = String(valor ?? '').trim();
    if (!texto || texto === '-' || texto.toLowerCase() === 'n/a') return '0.00';
    if (/^[+-]?\d+(?:[.,]\d+)?$/.test(texto)) return Number(texto.replace(',', '.')).toFixed(2);
    return texto;
}

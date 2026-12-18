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
    const hojas = area.classList.contains('tickets-separados') ? [...area.children] : [area];
    const reglas = hojas.map((hoja, indice) => {
        const altoMm = Math.ceil(hoja.getBoundingClientRect().height * 25.4 / 96) + 2;
        const nombre = hojas.length === 1 ? 'ticket-roll' : `ticket-roll-${indice + 1}`;
        const pagina = `@page ${nombre} { size: 80mm ${altoMm}mm; margin: 0; }`;
        if (hoja === area) return pagina;
        return `${pagina}
            @media print { #printArea.tickets-separados > :nth-child(${indice + 1}) { page: ${nombre}; } }`;
    });
    area.classList.remove('midiendo-ticket');
    estilo.textContent = reglas.join('\n');
    window.print();
}

function formatearValorRxLab(valor) {
    const texto = String(valor ?? '').trim();
    if (!texto || texto === '-' || texto.toLowerCase() === 'n/a') return '0.00';
    if (/^[+-]?\d+(?:[.,]\d+)?$/.test(texto)) return Number(texto.replace(',', '.')).toFixed(2);
    return texto;
}

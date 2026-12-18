let iniciandoSesionModulo = false;

const contenedorModulo = document.getElementById('appContainer');
if (contenedorModulo) {
    const estadoCarga = document.createElement('div');
    estadoCarga.id = 'estadoCargaModulo';
    estadoCarga.setAttribute('role', 'status');
    estadoCarga.textContent = 'Cargando módulo…';
    contenedorModulo.after(estadoCarga);
    setTimeout(() => estadoCarga.classList.add('listo'), 240);
}

async function handleLogin() {
    if (iniciandoSesionModulo) return;
    const usuario = document.getElementById('loginUser');
    const clave = document.getElementById('loginPass');
    const boton = clave.form.querySelector('button[type="submit"]');
    const modulo = window.location.pathname.split('/').pop().toLowerCase();
    iniciandoSesionModulo = true;
    boton.disabled = true;
    try {
        const response = await fetch('/api/auth/login', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: usuario.value.trim(), password: clave.value, modulo })
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || 'No se pudo iniciar sesión.');
        clave.value = '';
        if (data.moduloInicio && data.moduloInicio !== modulo) {
            window.location.replace('/' + data.moduloInicio);
        } else {
            window.location.reload();
        }
    } catch (error) {
        showToast(error.message, 'error');
    } finally {
        iniciandoSesionModulo = false;
        boton.disabled = false;
    }
}

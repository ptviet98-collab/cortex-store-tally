const n = document.getElementById('n');
n.textContent = localStorage.n || 0;
document.getElementById('b').onclick = () => { n.textContent = localStorage.n = Number(n.textContent) + 1; };

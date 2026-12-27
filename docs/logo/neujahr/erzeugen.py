"""Entwürfe Silvester/Neujahr: Der Turm im Nupplo-Logo wird Rakete oder Kleeblatt.
Aufruf: python3 erzeugen.py <Zielordner>. Kasten 476 x 730, Grundlinie bei y=700,
dieselben Maße wie icons/turm-baum.svg, damit nur das Bild getauscht werden muss."""
import sys, os
ZIEL = sys.argv[1]
G,GD,B,BD,R,RD,Y,YD = "#00963E","#00702E","#0057A6","#003F7A","#D01012","#A50D0F","#FFCF00","#E0B400"
K = 'stroke="#1D1D1B" stroke-width="14" stroke-linejoin="round"'
n = 0
def stein(x0, x1, y0, y1, f, d, kante=""):
    global n; n += 1
    r = 'rx="42"'
    w, h = x1-x0, y1-y0
    s = f'<clipPath id="k{n}"><rect x="{x0}" y="{y0}" width="{w}" height="{h}" {r}/></clipPath>'
    s += f'<rect x="{x0}" y="{y0}" width="{w}" height="{h}" {r} fill="{f}"/>'
    s += f'<rect x="{x0}" y="{y1-.3*h}" width="{w}" height="{.3*h}" fill="{d}" clip-path="url(#k{n})"/>'
    return s + (f'<rect x="{x0}" y="{y0}" width="{w}" height="{h}" {r} fill="none" {kante}/>' if kante else "")
def flamme(cx, y, s=1):
    return (f'<path d="M{cx-70*s},{y} Q{cx-80*s},{y+70*s} {cx},{y+150*s} Q{cx+80*s},{y+70*s} {cx+70*s},{y} Z" fill="#F57C00"/>'
            f'<path d="M{cx-36*s},{y} Q{cx-40*s},{y+45*s} {cx},{y+92*s} Q{cx+40*s},{y+45*s} {cx+36*s},{y} Z" fill="#FFE680"/>')
def rakete_a():
    """Der Turm selbst startet: gelbe Spitze, rot, blau, grün mit Flossen."""
    s = flamme(238, 545)
    s += f'<path d="M120,420 Q20,470 14,590 Q80,560 130,556 Z M356,420 Q456,470 462,590 Q396,560 346,556 Z" fill="{GD}"/>'
    s += stein(108,368,420,560,G,GD) + stein(108,368,270,410,B,BD) + stein(108,368,120,260,R,RD)
    s += f'<path d="M238,-75 Q340,0 366,110 H110 Q136,0 238,-75 Z" fill="{Y}" {K}/>'
    return s
def rakete_b():
    """Silvesterrakete am Holzstab, schräg im Flug."""
    s = '<g transform="rotate(14 238 340)">'
    s += '<rect x="219" y="380" width="38" height="330" rx="14" fill="#A9713B"/>'
    s += stein(122,354,330,455,G,GD)+stein(122,354,215,322,B,BD)+stein(122,354,100,207,R,RD)
    s += f'<path d="M238,-78 L376,92 H100 Z" fill="{Y}" {K}/>'
    s += '</g>'
    for x,y,r,f in ((95,560,20,Y),(60,650,14,R),(150,640,16,Y),(290,600,15,R),(330,680,18,Y)):
        s += f'<circle cx="{x}" cy="{y}" r="{r}" fill="{f}" stroke="#1D1D1B" stroke-width="7"/>'
    return s
BLATT = "M0,0 C-45,-45 -150,-90 -138,-172 C-128,-236 -40,-240 0,-178 C40,-240 128,-236 138,-172 C150,-90 45,-45 0,0 Z"
def klee(farben, kante="#1D1D1B", breite=11):
    """Vier Herzblätter schräg im Kreuz, Stiel bis zur Grundlinie."""
    s = f'<path d="M238,235 Q250,480 330,690" fill="none" stroke="{GD}" stroke-width="50" stroke-linecap="round"/>'
    for w,(f,d) in zip((45,135,225,315), farben):
        s += (f'<g transform="translate(238 215) rotate({w}) translate(0 -12) scale(1.02)"><path d="{BLATT}" fill="{f}" stroke="{kante}" stroke-width="{breite}" stroke-linejoin="round"/>'
              f'<path d="M0,-25 V-125" stroke="{d}" stroke-width="16" stroke-linecap="round"/></g>')
    return s
W = {"rakete-a": rakete_a(), "rakete-b": rakete_b(),
     "klee-a": klee([(G,"#00702E")]*4, "#005A25", 12), "klee-b": klee([(R,RD),(B,BD),(G,GD),(Y,YD)])}
for k,s in W.items():
    open(os.path.join(ZIEL,k+".svg"),"w").write(f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="-20 -90 516 800">{s}</svg>')

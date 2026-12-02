# Test Book of Climate

## List of Symbols and Definitions

Only the principal symbols are listed. A horizontal vector is indicated by sans serif type.

| $a_{\lambda}$ | absorptivity for radiation at wavelength $\lambda$ (1) speed of light (2) condensation rate |
| --- | --- |
| conductive capacity of the surface layer |  |
| $c$ | three-dimensional wind velocity = (u, v, w) |
| $f$ | (1) Coriolis parameter = $2\Omega \sin \phi$; (2) frequency; (3) feedback of a system |
| $g$ | acceleration due to gravity |
| $\mathbf{g}$ | apparent gravity vector |
|  | correlation coefficient |
| $v$ | northward wind component |
| | horizontal wind vector = (u,v) |

### Example of Nomenclature

$$
\langle [ \overline{vA} ] \rangle = \langle [ \overline{v'A'} ] \rangle + \langle [ \bar{v}^{*} \bar{A}^{*} ] \rangle
$$

$\langle [\overline{vA}] \rangle$ vertical average of northward transport of A due to all motions

$\langle [\bar{v}^{*}\overline{A}^{*}] \rangle$ vertical average of northward transport of A resulting from stationary eddies

## 1. Introduction

The climate system is studied as a physical system. The Coriolis parameter $f$ appears in the momentum equation, where $f = 2\Omega \sin \phi$.

### 1.1 Scope and Background

We regard the climate as the mean physical state of the climatic system. The vorticity is the curl of the velocity field, computed with the operator curl.

### 1.2 Layout of the Book

The book describes the atmosphere, ocean and cryosphere. Chapter 2 introduces the basic equations, and Appendix A summarizes Fourier analysis.

## 2. Nature of the Problem

The nature of the problem is thermodynamic and dynamic at the same time.

### 2.1 Introduction

A thermodynamic system exchanges energy with its environment. The pressure $p$ and the density $\rho$ define the state.

### 2.2 Feedback Processes

A feedback of a system can amplify or damp a perturbation. The frequency $f$ of a periodic forcing is used in Chapter 12.

Figure 2.1 Schematic diagram of the total climate system.

Table 2.1 Observed energy fluxes.

| Component | Value |
| --- | --- |
| atmosphere | 100 |
| ocean | 200 |

## 3. Basic Equations

The basic equations are introduced next.

### 3.1 Equation of Continuity

The continuity equation relates divergence and the rate of change of density.

$$
\frac{\partial \rho}{\partial t} + \mathrm{div}(\rho \mathbf{v}) = 0 \tag{3.1}
$$

### 3.2 Equations of Motion

The momentum equation includes the Coriolis term $f \mathbf{v}$ and the pressure gradient.

$$
\frac{d\mathbf{v}}{dt} = -f \mathbf{k} \times \mathbf{v} - \frac{1}{\rho} \mathrm{grad} p \tag{3.2}
$$

where $f$ is the Coriolis parameter and $\mathbf{v}$ the horizontal wind vector.

## Appendix A. Fourier Components

### A1. Introduction

Fourier analysis decomposes a field into harmonics.

$$
F(x) = \sum_{n=0}^{\infty} a_n \cos(n x) + b_n \sin(n x) \tag{A1}
$$

### A2. The Spectrum

The spectrum is the squared amplitude of each harmonic.

## Appendix B. Empirical Orthogonal Functions

### B1. The Problem

EOF analysis finds the dominant modes of variability.

$$
\mathbf{C} \mathbf{e} = \lambda \mathbf{e} \tag{B1}
$$

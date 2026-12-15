'use client';

import { useState } from 'react';
import Image from 'next/image';
import { Menu, LogOut } from 'lucide-react';
import { buttonVariants } from '@/components/ui/button';
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuLabel,
    DropdownMenuSeparator,
    DropdownMenuTrigger
} from '@/components/ui/dropdown-menu';
import { Sheet, SheetContent, SheetTrigger } from '@/components/ui/sheet';
import { Avatar } from '@/components/ui/avatar';
import { useRouter } from 'next/navigation';
import { cn } from '@/lib/utils';
import { useUser } from '@/components/user-provider';
import { HeaderSearch } from '@/components/layout/header-search';
import { HeaderNotifications } from '@/components/layout/header-notifications';
import { NavTree } from '@/components/layout/nav-tree';

export function Header() {
    const router = useRouter();
    const currentUser = useUser();
    const [mobileNavOpen, setMobileNavOpen] = useState(false);

    const handleLogout = async () => {
        // La access_token es httpOnly: solo el servidor (proxy) puede vaciarla.
        try {
            await fetch('/api/auth/logout', { method: 'POST', keepalive: true });
        } catch {
            // Sin red no hay nada más que hacer: el proxy limpia la sesión
            // en la siguiente petición (cookie inválida → 401 + limpieza).
        }
        router.push('/login');
        router.refresh();
    };

    return (
        <header className="sticky top-0 z-30 flex h-18 items-center justify-between gap-3 sm:gap-6 border-b border-gray-200 bg-white px-3 sm:px-6">
            {/* Izquierda: Menú Móvil + Buscador */}
            <div className="flex flex-1 min-w-0 items-center gap-3">
                <Sheet open={mobileNavOpen} onOpenChange={setMobileNavOpen}>
                    <SheetTrigger className={cn(buttonVariants({ variant: "outline", size: "icon" }), "shrink-0 md:hidden rounded-none border-gray-200 bg-white text-gray-700 hover:bg-gray-50 hover:text-primary-hover transition-colors")}>
                        <Menu className="h-5 w-5" />
                        <span className="sr-only">Toggle navigation menu</span>
                    </SheetTrigger>
                    <SheetContent side="left" className="flex w-[85vw] max-w-72 flex-col bg-primary-hover text-white border-r border-primary-ink p-0 rounded-none shadow-lg">
                        <div className="flex h-18 items-center gap-3 px-6 border-b border-primary-ink bg-primary-active">
                            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-white p-0.5 shadow-sm overflow-hidden">
                                <Image
                                    src="/logo-ocri.png"
                                    alt="Logo OCRI"
                                    width={40}
                                    height={40}
                                    className="size-full object-contain"
                                    priority
                                />
                            </div>
                            <div className="flex flex-col min-w-0">
                                <span className="font-bold tracking-tight text-white text-sm truncate">OCRI - UNCP</span>
                                <span className="text-[10px] text-gray-300 font-medium uppercase tracking-wider truncate">
                                    Oficina de Relaciones Interinstitucionales
                                </span>
                            </div>
                        </div>
                        <div className="flex-1 overflow-auto py-6">
                            <NavTree onNavigate={() => setMobileNavOpen(false)} />
                        </div>
                    </SheetContent>
                </Sheet>

                {/* Buscador Estilo Escritorio */}
                <div className="hidden sm:flex flex-1 min-w-0 items-center relative">
                    <HeaderSearch />
                </div>
            </div>

            {/* Derecha: Notificaciones + Perfil (ancho fijo, nunca se aplasta) */}
            <div className="flex shrink-0 items-center gap-3">
                <HeaderNotifications />
                <div className="h-6 w-px bg-gray-200 shrink-0" />

                <DropdownMenu>
                    <DropdownMenuTrigger className="flex shrink-0 items-center gap-2.5 rounded-none focus:outline-none py-1 px-1.5 hover:bg-gray-50 transition-colors group border border-transparent cursor-pointer">
                        <Avatar size="lg" className="size-10 shrink-0 rounded-full bg-white border border-gray-200 shadow-sm overflow-hidden p-0.5">
                            <Image
                                src="/logo-ocri.png"
                                alt="Logo OCRI"
                                width={40}
                                height={40}
                                className="size-full object-contain"
                                priority
                            />
                        </Avatar>
                        <div className="hidden lg:flex flex-col text-left leading-tight whitespace-nowrap pr-1">
                            <span className="text-xs font-bold text-gray-800 group-hover:text-primary-hover transition-colors">
                                OCRI
                            </span>
                            <span className="text-[11px] text-gray-500 font-medium">
                                UNCP
                            </span>
                        </div>
                    </DropdownMenuTrigger>

                    <DropdownMenuContent align="end" className="w-72 p-0 bg-white border border-gray-200 shadow-sm rounded-none">
                        <DropdownMenuLabel className="font-normal px-4 py-3 bg-gray-50 border-b border-gray-200">
                            <div className="flex flex-col space-y-1">
                                <p className="text-sm font-semibold text-gray-900">{currentUser?.name || 'OCRI - UNCP'}</p>
                                {currentUser?.email && (
                                    <p className="text-xs text-gray-500 truncate" title={currentUser.email}>
                                        {currentUser.email}
                                    </p>
                                )}
                            </div>
                        </DropdownMenuLabel>

                        <DropdownMenuSeparator className="bg-gray-200 m-0" />

                        <div className="py-1 bg-gray-50">
                            <DropdownMenuItem
                                onClick={handleLogout}
                                className="px-4 py-2.5 text-sm text-red-600 hover:bg-red-50 hover:text-red-700 rounded-none cursor-pointer font-medium border-l-2 border-transparent hover:border-red-600 transition-all"
                            >
                                <LogOut className="mr-2.5 h-4 w-4" />
                                <span>Cerrar sesión</span>
                            </DropdownMenuItem>
                        </div>
                    </DropdownMenuContent>
                </DropdownMenu>
            </div>
        </header>
    );
}
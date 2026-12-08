import { useState } from 'react';
import { useAuth } from '@/contexts/AuthContext';
import { useNavigate } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Factory, Eye, EyeOff, Loader2 } from 'lucide-react';
import { useToast } from '@/hooks/use-toast';

export default function Login() {
  const [employeeId, setEmployeeId] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [isLoggingIn, setIsLoggingIn] = useState(false);
  const { login } = useAuth();
  const navigate = useNavigate();
  const { toast } = useToast();

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isLoggingIn) return;

    if (!employeeId.trim()) {
      toast({ title: '請輸入員工編號', variant: 'destructive' });
      return;
    }
    if (!password.trim()) {
      toast({ title: '請輸入密碼', variant: 'destructive' });
      return;
    }

    setIsLoggingIn(true);
    try {
      const result = await login(employeeId, password);
      if (result.success) {
        if (result.error) {
          // Login succeeded but with a warning (e.g., offline mode)
          toast({ title: '登入成功', description: result.error });
        }
        navigate('/dashboard');
      } else {
        toast({
          title: '登入失敗',
          description: result.error || '請確認員工編號及密碼是否正確',
          variant: 'destructive',
        });
      }
    } catch {
      toast({
        title: '登入失敗',
        description: '系統異常，請稍後重試',
        variant: 'destructive',
      });
    } finally {
      setIsLoggingIn(false);
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center relative overflow-hidden">
      {/* Background Image */}
      <div
        className="absolute inset-0 bg-cover bg-center bg-no-repeat"
        style={{ backgroundImage: "url('/assets/foundry-bg.jpg')" }}
      />
      {/* Dark Overlay */}
      <div className="absolute inset-0 bg-black/60 backdrop-blur-sm" />

      {/* Login Card */}
      <Card className="relative z-10 w-full max-w-md bg-zinc-800/90 border-zinc-700 shadow-2xl backdrop-blur-md mx-4">
        <CardHeader className="text-center">
          <div className="flex justify-center mb-4">
            <div className="w-16 h-16 rounded-full bg-amber-500/20 flex items-center justify-center">
              <Factory className="w-8 h-8 text-amber-500" />
            </div>
          </div>
          <CardTitle className="text-2xl text-zinc-100">鑄造工廠生產紀錄系統</CardTitle>
          <p className="text-sm text-zinc-400 mt-1">請以員工編號登入</p>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleSubmit} className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="employeeId" className="text-zinc-300">員工編號</Label>
              <Input
                id="employeeId"
                type="text"
                autoComplete="username"
                value={employeeId}
                onChange={e => setEmployeeId(e.target.value)}
                placeholder="輸入員工編號"
                className="bg-zinc-700 border-zinc-600 text-zinc-100 placeholder:text-zinc-500"
                disabled={isLoggingIn}
                required
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="password" className="text-zinc-300">密碼</Label>
              <div className="relative">
                <Input
                  id="password"
                  autoComplete="current-password"
                  type={showPassword ? 'text' : 'password'}
                  value={password}
                  onChange={e => setPassword(e.target.value)}
                  placeholder="輸入密碼"
                  className="bg-zinc-700 border-zinc-600 text-zinc-100 placeholder:text-zinc-500 pr-10"
                  disabled={isLoggingIn}
                  required
                />
                <button
                  type="button"
                  onClick={() => setShowPassword(!showPassword)}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-zinc-400 hover:text-zinc-200 transition-colors"
                >
                  {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
            </div>
            <Button
              type="submit"
              className="w-full bg-amber-500 hover:bg-amber-600 text-zinc-900 font-semibold"
              disabled={isLoggingIn}
            >
              {isLoggingIn ? (
                <span className="flex items-center gap-2">
                  <Loader2 className="w-4 h-4 animate-spin" />
                  驗證中...
                </span>
              ) : (
                '登入'
              )}
            </Button>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}
